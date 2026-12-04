import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { currentProcessEnvironment } from '../../../src/command.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { listAppProcessesByBundleId } from './app-process.ts';
import type { DesktopDevStack } from './contract.ts';
import { createDevEventJournal, type DevEventJournal, type DevFact } from './events.ts';
import { onDesktopDevLeaderExit, processGone } from './leader.ts';
import { type LockfileWatcher, watchLockfiles } from './lockfile-watch.ts';
import { type LogFifoHandle, openLogFifo } from './log-fifo.ts';
import { createLogFramer, DevLogWriter, type LogFramer } from './log-writer.ts';
import {
  DEV_GROUP_DRAIN_MS,
  type ProcessGroupPorts,
  retireDesktopDevGroup,
} from './process-group.ts';
import {
  awaitDesktopDevRestart,
  createRestartGateProbes,
  DEV_RESTART_WAIT_MS,
  type RestartGateProbes,
} from './restart-gate.ts';
import { buildDesktopDevStackEnv } from './stack-env.ts';

export interface DesktopDevOwnerOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
  readonly drainTimeoutMs?: number;
  readonly lockfileIntervalMs?: number;
  readonly lockfileSettleMs?: number;
  readonly restartWaitMs?: number;
  readonly installSignalHandlers?: boolean;
  readonly journal?: DevEventJournal;
  readonly gateProbes?: RestartGateProbes;
  readonly groupPorts?: ProcessGroupPorts;
  readonly createFifo?: (fifoPath: string) => Promise<void>;
}

export interface DesktopDevOwnerHandle {
  readonly pid: number | undefined;
  readonly done: Promise<number>;
  stop(reason?: string): void;
}

async function writeGroupRecordAtomic(groupFile: string, pid: number): Promise<void> {
  const tmpGroupFile = `${groupFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFileExactMode(
      tmpGroupFile,
      `${JSON.stringify({ owner: process.pid, pid })}\n`,
      { mode: 0o600, flag: 'wx' },
    );
    await rename(tmpGroupFile, groupFile);
  } catch (error) {
    // tolerates: remove orphaned temporary group record if atomic rename fails.
    await unlink(tmpGroupFile).catch(() => undefined);
    throw error;
  }
}

function attachLogPipe(
  stream: NodeJS.ReadableStream | null,
  writer: DevLogWriter,
  framers: LogFramer[],
  isClosed: () => boolean,
): void {
  if (!stream) return;
  const framer = createLogFramer(writer);
  framers.push(framer);
  stream.on('data', (chunk: Buffer | string) => {
    if (isClosed()) return;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    framer.push(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  });
  stream.on('end', () => {
    if (!isClosed()) framer.close();
  });
}

function buildOwnerGateProbes(
  stack: DesktopDevStack,
  options: DesktopDevOwnerOptions,
): RestartGateProbes {
  return (
    options.gateProbes ??
    createRestartGateProbes({
      sealDirectory: stack.restartGate.sealDirectory,
      appRunning: async () =>
        (
          await listAppProcessesByBundleId(stack.bundleId, {
            env: options.env,
          })
        ).length > 0,
      ...(stack.restartGate.activeWork === undefined
        ? {}
        : { activeWork: stack.restartGate.activeWork }),
    })
  );
}

function closeLogResources(
  fifoSink: LogFifoHandle | null,
  framers: readonly LogFramer[],
  markClosed: () => void,
  writer: DevLogWriter,
): void {
  if (fifoSink !== null) {
    try {
      fifoSink.stop();
    } catch {
      // tolerates: FIFO listener teardown error during cleanup must not block remaining teardown.
    }
  }
  for (const framer of framers) {
    try {
      framer.close();
    } catch {
      // tolerates: framer flush error during cleanup must not block writer close.
    }
  }
  markClosed();
  try {
    writer.close();
  } catch {
    // tolerates: log writer close error during cleanup must not block shutdown or rollback.
  }
}

type OwnerSignalHandler = readonly [NodeJS.Signals, () => void];

function removeOwnerSignalHandlers(handlers: readonly OwnerSignalHandler[]): void {
  for (const [signal, listener] of handlers) process.off(signal, listener);
}

interface OwnerInitCleanup {
  readonly shutdownAbort: AbortController;
  readonly lockfileWatcher: LockfileWatcher | null;
  readonly signalHandlers: readonly OwnerSignalHandler[];
  readonly signalsInstalled: boolean;
  readonly childPid: number | undefined;
  readonly groupFile: string;
  readonly groupFileWritten: boolean;
  readonly fifoSink: LogFifoHandle | null;
  readonly framers: readonly LogFramer[];
  readonly markClosed: () => void;
  readonly writer: DevLogWriter;
}

async function rollbackOwnerInit(state: OwnerInitCleanup): Promise<void> {
  state.shutdownAbort.abort();
  if (state.lockfileWatcher !== null) {
    try {
      state.lockfileWatcher.stop();
    } catch {
      // tolerates: best-effort lockfile watcher teardown during init rollback.
    }
  }
  if (state.signalsInstalled) removeOwnerSignalHandlers(state.signalHandlers);
  if (state.childPid !== undefined) {
    try {
      process.kill(-state.childPid, 'SIGTERM');
    } catch {
      // tolerates: best-effort detached group termination during init rollback.
    }
  }
  if (state.groupFileWritten) {
    // tolerates: best-effort group file removal during init rollback.
    await unlink(state.groupFile).catch(() => undefined);
  }
  closeLogResources(state.fifoSink, state.framers, state.markClosed, state.writer);
}

function createOwnerRecorder(
  journal: DevEventJournal,
  safeLog: (message: string) => void,
) {
  return (
    fact: Pick<DevFact, 'type' | 'code'> & {
      readonly reason?: string;
      readonly metrics?: Readonly<Record<string, number>>;
    },
  ): void => {
    try {
      journal.record({
        lineageId: 'dev:stack',
        attemptId: `owner-${process.pid}`,
        attemptOrdinal: 0,
        recovery: 'none',
        stage: 'owner',
        ...fact,
      });
    } catch (error) {
      safeLog(`event journal write failed: ${String(error)}`);
    }
  };
}

function spawnOwnerChild(
  stack: DesktopDevStack,
  options: DesktopDevOwnerOptions,
): ChildProcess {
  const [program, ...args] = stack.appCommand;
  const ambientEnv = options.env ?? currentProcessEnvironment();
  const childEnv = buildDesktopDevStackEnv(ambientEnv, {
    nativeLogPath: stack.nativeLogFifo,
    nativeLogEnvVar: stack.nativeLogEnvVar,
    appLogLevel: stack.appLogLevel,
    ...(options.extraEnv === undefined ? {} : { extra: options.extraEnv }),
  });
  return spawn(program, args, {
    cwd: stack.appCwd,
    env: childEnv,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function retireOwnerGroup(
  stack: DesktopDevStack,
  options: DesktopDevOwnerOptions,
  currentOwner?: number,
): Promise<void> {
  return retireDesktopDevGroup(stack.groupFile, stack.repositoryRoot, {
    ownerCommandMatcher: stack.ownerCommandMatcher,
    ...(currentOwner === undefined
      ? {}
      : {
          currentOwner,
          timeoutMs: options.drainTimeoutMs ?? DEV_GROUP_DRAIN_MS,
        }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.groupPorts === undefined ? {} : { ports: options.groupPorts }),
  });
}

/**
 * Supervise a desktop-dev stack in its own process group: retire any orphaned prior group,
 * merge child stdout/stderr and the native log FIFO into a rotating log file, watch declared
 * lockfiles through the restart gate, record supervision facts, and drain the group on exit.
 */
export async function startDesktopDevOwner(
  stack: DesktopDevStack,
  options?: DesktopDevOwnerOptions,
): Promise<DesktopDevOwnerHandle> {
  const resolvedOptions: DesktopDevOwnerOptions = options ?? {};
  await mkdirExactMode(stack.logDirectory, { mode: 0o700, recursive: true });
  const writer = new DevLogWriter(stack.logFile);
  let writerClosed = false;
  const markClosed = (): void => {
    writerClosed = true;
  };
  const safeLog = (message: string): void => {
    if (writerClosed) return;
    try {
      writer.write(`[dev-owner] ${new Date().toISOString()} ${message}\n`);
    } catch {
      // tolerates: log writer error during shutdown or rollback must not block cleanup or hang done.
    }
  };
  const journal = resolvedOptions.journal ?? createDevEventJournal(stack.eventsDirectory);
  const record = createOwnerRecorder(journal, safeLog);

  const framers: LogFramer[] = [];
  let fifoSink: LogFifoHandle | null = null;
  let child: ChildProcess | null = null;
  let groupFileWritten = false;
  let signalsInstalled = false;
  let lockfileWatcher: LockfileWatcher | null = null;
  let lockfileRestartPromise: Promise<void> | null = null;
  let spawnError: Error | null = null;
  let stopping = false;
  let stopReason = 'leader exited';
  const shutdownAbort = new AbortController();

  const stop = (reason = 'requested'): void => {
    if (stopping) return;
    stopping = true;
    stopReason = reason;
    shutdownAbort.abort();
    safeLog(`shutdown ${reason}`);
    if (child?.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch (error) {
        safeLog(`signal failed: ${String(error)}`);
      }
    }
  };

  const signalHandlers: readonly OwnerSignalHandler[] = [
    ['SIGINT', () => stop('SIGINT')],
    ['SIGTERM', () => stop('SIGTERM')],
    ['SIGHUP', () => stop('SIGHUP')],
  ];
  const installSignals = resolvedOptions.installSignalHandlers !== false;

  try {
    try {
      await retireOwnerGroup(stack, resolvedOptions);
    } catch (error) {
      safeLog(`the previous owner's group was not retired: ${String(error)}`);
      throw error;
    }

    const nativeFramer = createLogFramer(writer);
    framers.push(nativeFramer);
    const openedFifo = await openLogFifo(
      stack.nativeLogFifo,
      (bytes) => {
        if (!writerClosed) nativeFramer.push(bytes);
      },
      () => {
        if (!writerClosed) nativeFramer.close();
      },
      {
        ...(resolvedOptions.env === undefined ? {} : { env: resolvedOptions.env }),
        ...(resolvedOptions.createFifo === undefined
          ? {}
          : { createFifo: resolvedOptions.createFifo }),
      },
    );
    fifoSink = openedFifo;

    const spawned = spawnOwnerChild(stack, resolvedOptions);
    child = spawned;
    spawned.on('error', (error) => {
      spawnError = error;
      safeLog(`spawn failed: ${String(error)}`);
    });
    attachLogPipe(spawned.stdout, writer, framers, () => writerClosed);
    attachLogPipe(spawned.stderr, writer, framers, () => writerClosed);

    if (spawned.pid !== undefined) {
      await writeGroupRecordAtomic(stack.groupFile, spawned.pid);
      groupFileWritten = true;
    }
    safeLog(`started group=${spawned.pid ?? 'unknown'}`);
    record({
      type: 'service_started',
      code: 'DEV_STACK_STARTED',
      ...(spawned.pid === undefined ? {} : { metrics: { group: spawned.pid } }),
    });

    if (installSignals) {
      for (const [signal, listener] of signalHandlers) process.on(signal, listener);
      signalsInstalled = true;
    }

    const gateProbes = buildOwnerGateProbes(stack, resolvedOptions);
    const onRestartWait = (error: Error): void =>
      safeLog(`waiting for active work to finish: ${error.message}`);
    const runLockfileRestart = async (relative: string): Promise<void> => {
      let cleared = false;
      try {
        const outcome = await awaitDesktopDevRestart(
          {
            holder: process.pid,
            waitMs: resolvedOptions.restartWaitMs ?? DEV_RESTART_WAIT_MS,
            signal: shutdownAbort.signal,
            onWait: onRestartWait,
          },
          gateProbes,
        );
        if (shutdownAbort.signal.aborted) {
          if (outcome === 'sealed') {
            try {
              await gateProbes.lift(process.pid);
            } catch (liftError) {
              safeLog(`restart seal lift after abort failed: ${String(liftError)}`);
            }
          }
          return;
        }
        stop(`lockfile ${relative} (gate ${outcome})`);
      } catch (error) {
        if (shutdownAbort.signal.aborted) return;
        cleared = true;
        lockfileRestartPromise = null;
        try {
          await startLockfileWatch();
        } catch (watchError) {
          safeLog(`lockfile watch restart failed: ${String(watchError)}`);
        }
        safeLog(
          `${relative} changed, but the restart gate stayed closed: ${String(error)}; the stack keeps running`,
        );
      } finally {
        if (!cleared) lockfileRestartPromise = null;
      }
    };
    const startLockfileWatch = async (): Promise<void> => {
      if (stack.lockfiles.length === 0 || stopping || shutdownAbort.signal.aborted)
        return;
      lockfileWatcher = await watchLockfiles(
        stack.lockfiles,
        (file) => {
          if (stopping || lockfileRestartPromise !== null) return;
          const relative = path.relative(stack.repositoryRoot, file);
          safeLog(`${relative} changed; restarting once the restart gate opens`);
          lockfileRestartPromise = runLockfileRestart(relative);
        },
        {
          ...(resolvedOptions.lockfileIntervalMs === undefined
            ? {}
            : { intervalMs: resolvedOptions.lockfileIntervalMs }),
          ...(resolvedOptions.lockfileSettleMs === undefined
            ? {}
            : { settleMs: resolvedOptions.lockfileSettleMs }),
          onError: (error) => safeLog(`lockfile watch error: ${String(error)}`),
        },
      );
    };
    await startLockfileWatch();

    const { promise: done, resolve: resolveDone } = Promise.withResolvers<number>();
    let finished = false;
    const finish = async (code: number | null, signal: string | null): Promise<void> => {
      if (finished) return;
      finished = true;
      let failed = false;
      try {
        safeLog(`leader exited code=${code} signal=${signal}; draining the group`);
        shutdownAbort.abort();
        try {
          lockfileWatcher?.stop();
        } catch {
          // tolerates: lockfile watcher stop error must not block group drain or done resolution.
        }
        if (lockfileRestartPromise !== null) {
          // tolerates: lockfile restart rejection during shutdown must not block group drain.
          await lockfileRestartPromise.catch(() => undefined);
        }
        if (signalsInstalled) {
          removeOwnerSignalHandlers(signalHandlers);
          signalsInstalled = false;
        }
        try {
          await retireOwnerGroup(stack, resolvedOptions, process.pid);
        } catch (error) {
          failed = true;
          safeLog(`the group was not drained: ${String(error)}`);
        }
        try {
          await gateProbes.lift(process.pid);
        } catch (error) {
          safeLog(`restart seal lift failed: ${String(error)}`);
        }
        record({
          type: 'service_stopped',
          code: 'DEV_STACK_STOPPED',
          reason: stopping ? stopReason : `leader exited code=${code} signal=${signal}`,
          metrics: { drained: failed ? 0 : 1 },
        });
        closeLogResources(openedFifo, framers, markClosed, writer);
      } finally {
        resolveDone(failed ? 1 : stopping ? 0 : (code ?? 1));
      }
    };

    const leaderWatcher = onDesktopDevLeaderExit(spawned, finish, {
      gone: (pid) => processGone(pid, { env: resolvedOptions.env }),
    });
    if (spawnError !== null) {
      leaderWatcher.stop();
      void finish(1, null);
    } else if (spawned.exitCode !== null || spawned.signalCode !== null) {
      leaderWatcher.stop();
      void finish(spawned.exitCode, spawned.signalCode);
    }

    return {
      pid: spawned.pid,
      done,
      stop,
    };
  } catch (error) {
    await rollbackOwnerInit({
      shutdownAbort,
      lockfileWatcher,
      signalHandlers,
      signalsInstalled,
      childPid: child?.pid,
      groupFile: stack.groupFile,
      groupFileWritten,
      fifoSink,
      framers,
      markClosed,
      writer,
    });
    throw error;
  }
}
