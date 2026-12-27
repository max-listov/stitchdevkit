import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import {
  ambientEnvironmentWithoutInspector,
  currentProcessEnvironment,
  runFiniteCommand,
} from '../../../src/command.ts';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { type AppProcess, listAppProcessesByBundleId } from './app-process.ts';
import {
  type BundleRunnerWatcherHandle,
  createSafeRunnerLogger,
  DEFAULT_STOP_GRACE_MS,
  defaultOpenBundle,
  defaultSignalPid,
  installStdioEpipeGuards,
  liftRunnerSeal,
  resolveDebugDir,
  spawnDetachedParentExitWatcher,
  stopThroughGate,
} from './bundle-runner-lifecycle.ts';
import {
  type BundleStageToolPorts,
  defaultBundleStageToolPorts,
  stageBundleBuild,
} from './bundle-stage.ts';
import {
  type BundleSwapPorts,
  describeLaunchServicesFailure,
  swapAppBundle,
} from './bundle-swap.ts';
import type { DesktopDevStack } from './contract.ts';
import { DesktopDevError } from './errors.ts';
import { processGone } from './leader.ts';
import { type LogFifoWriter, openLogFifoWriter } from './log-fifo.ts';
import {
  createRestartGateProbes,
  DEV_RESTART_WAIT_MS,
  type RestartGateProbes,
} from './restart-gate.ts';

const DEFAULT_START_TIMEOUT_MS = 10_000;
const PASSTHROUGH_TIMEOUT_MS = 30 * 60 * 1_000;
const SHUTDOWN_SIGNALS: readonly ('SIGTERM' | 'SIGINT' | 'SIGHUP')[] = [
  'SIGTERM',
  'SIGINT',
  'SIGHUP',
];

export interface BundleRunnerPorts extends Partial<BundleStageToolPorts> {
  readonly listBundleApps?: (bundleId: string) => Promise<readonly AppProcess[]>;
  readonly openBundle?: (options: {
    readonly appPath: string;
    readonly nativeLogFifo: string | null;
  }) => Promise<void>;
  readonly openFifoWriter?: (fifoPath: string) => Promise<LogFifoWriter>;
  readonly runPassthrough?: (
    binaryPath: string,
    args: readonly string[],
  ) => Promise<number>;
  readonly swap?: BundleSwapPorts;
  readonly gateProbes?: RestartGateProbes;
  readonly signalPid?: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly isPidGone?: (pid: number) => Promise<boolean>;
  readonly spawnParentExitWatcher?: (
    runnerPid: number,
    appPid: number,
  ) => BundleRunnerWatcherHandle;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (message: string) => void;
}

export interface RunDesktopDevBundleOptions {
  readonly binaryPath: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly runnerPid?: number;
  readonly gateWaitMs?: number;
  readonly stopGraceMs?: number;
  readonly startTimeoutMs?: number;
  readonly installSignalHandlers?: boolean;
  readonly signal?: AbortSignal;
  readonly ports?: BundleRunnerPorts;
}

export interface RunDesktopDevBundleResult {
  readonly mode: 'passthrough' | 'bundle';
  readonly exitCode: number;
  readonly appPid: number | null;
  readonly staged: boolean;
  readonly swapped: boolean;
}

interface ResolvedRunnerPorts {
  readonly stageTools: BundleStageToolPorts;
  readonly listBundleApps: (bundleId: string) => Promise<readonly AppProcess[]>;
  readonly openBundle: (options: {
    readonly appPath: string;
    readonly nativeLogFifo: string | null;
  }) => Promise<void>;
  readonly openFifoWriter: (fifoPath: string) => Promise<LogFifoWriter>;
  readonly runPassthrough: (
    binaryPath: string,
    args: readonly string[],
  ) => Promise<number>;
  readonly swap?: BundleSwapPorts;
  readonly gateProbes: RestartGateProbes;
  readonly signalPid: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void;
  readonly isPidAlive: (pid: number) => boolean;
  readonly isPidGone: (pid: number) => Promise<boolean>;
  readonly spawnParentExitWatcher: (
    runnerPid: number,
    appPid: number,
  ) => BundleRunnerWatcherHandle;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (message: string) => void;
}

function resolveRunnerPorts(
  stack: DesktopDevStack,
  env: Readonly<Record<string, string | undefined>> | undefined,
  overrides: BundleRunnerPorts,
  getFifoWriter: () => LogFifoWriter | null,
): ResolvedRunnerPorts {
  const listBundleApps =
    overrides.listBundleApps ??
    ((bundleId) => listAppProcessesByBundleId(bundleId, { env }));
  const gateProbes =
    overrides.gateProbes ??
    createRestartGateProbes({
      sealDirectory: stack.restartGate.sealDirectory,
      appRunning: async () => (await listBundleApps(stack.bundleId)).length > 0,
      ...(stack.restartGate.activeWork === undefined
        ? {}
        : { activeWork: stack.restartGate.activeWork }),
    });
  const baseLog =
    overrides.log ?? ((message) => console.error(`[desktop-dev-bundle] ${message}`));
  return {
    stageTools: defaultBundleStageToolPorts(env, overrides),
    listBundleApps,
    openBundle: overrides.openBundle ?? ((opts) => defaultOpenBundle(opts, env)),
    openFifoWriter: overrides.openFifoWriter ?? openLogFifoWriter,
    runPassthrough:
      overrides.runPassthrough ??
      (async (binaryPath, args) => {
        const outcome = await runFiniteCommand({
          argv: [binaryPath, ...args],
          environment: ambientEnvironmentWithoutInspector({}, env),
          group: 'caller',
          output: 'inherit',
          timeoutMs: PASSTHROUGH_TIMEOUT_MS,
        });
        return outcome.exitCode ?? 1;
      }),
    gateProbes,
    signalPid: overrides.signalPid ?? defaultSignalPid,
    isPidAlive: overrides.isPidAlive ?? isProcessRunning,
    isPidGone: overrides.isPidGone ?? ((pid) => processGone(pid, { env })),
    spawnParentExitWatcher:
      overrides.spawnParentExitWatcher ??
      ((runnerPid, appPid) => spawnDetachedParentExitWatcher(runnerPid, appPid, env)),
    now: overrides.now ?? (() => performance.now()),
    sleep: overrides.sleep ?? ((ms) => sleepAbortable(ms)),
    log: createSafeRunnerLogger(baseLog, getFifoWriter),
    ...(overrides.swap === undefined ? {} : { swap: overrides.swap }),
  };
}

/**
 * Cargo/desktop runner primitive for staging, signing, swapping, and launching a thin macOS `.app`
 * bundle through LaunchServices (`open -g`) while proving a live native-log FIFO reader, keeping
 * shutdown decisions durable across closed parent pipes, and preserving restart-gate rollback safety.
 */
export async function runDesktopDevBundle(
  stack: DesktopDevStack,
  options: RunDesktopDevBundleOptions,
): Promise<RunDesktopDevBundleResult> {
  const args = options.args ?? [];
  let fifoWriter: LogFifoWriter | null = null;
  const ports = resolveRunnerPorts(
    stack,
    options.env,
    options.ports ?? {},
    () => fifoWriter,
  );
  const runnerPid = options.runnerPid ?? process.pid;
  const gateWaitMs = options.gateWaitMs ?? DEV_RESTART_WAIT_MS;
  const stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;

  if (path.basename(options.binaryPath) !== stack.binaryName) {
    const exitCode = await ports.runPassthrough(options.binaryPath, args);
    return { mode: 'passthrough', exitCode, appPid: null, staged: false, swapped: false };
  }

  const installSignals = options.installSignalHandlers !== false;
  const removeEpipeGuards = installStdioEpipeGuards();

  try {
    const debugDir = await resolveDebugDir(options.binaryPath);
    const appPath = path.join(debugDir, `${stack.productName}.app`);
    const ownPrefix = `${appPath}/Contents/MacOS/`;
    const executablePath = path.join(appPath, 'Contents', 'MacOS', stack.executableName);
    const stagedPath = `${appPath}.staged`;

    for (const existing of await ports.listBundleApps(stack.bundleId)) {
      if (!existing.executable.startsWith(ownPrefix)) {
        throw new DesktopDevError(
          'DEV_BUNDLE_FOREIGN_COPY',
          `${stack.bundleId} already runs from ${existing.executable} (pid ${existing.pid}): quit it first`,
        );
      }
    }

    const envSource = options.env ?? currentProcessEnvironment();
    const candidateFifo = envSource[stack.nativeLogEnvVar];
    let nativeLogFifo: string | null = null;
    if (candidateFifo !== undefined && candidateFifo.length > 0) {
      const fifoStat = await lstatOrNull(candidateFifo);
      if (fifoStat?.isFIFO()) {
        fifoWriter = await ports.openFifoWriter(candidateFifo);
        nativeLogFifo = candidateFifo;
      }
    }

    let staged = false;
    try {
      await stageBundleBuild(stack, options.binaryPath, stagedPath, ports.stageTools);
      staged = true;
    } catch (error) {
      ports.log(
        `the new build could not be staged (${error instanceof Error ? error.message : String(error)}); ${stack.productName} opens from the previous bundle`,
      );
    }

    const stopConfig = {
      runnerPid,
      gateWaitMs,
      stopGraceMs,
      productName: stack.productName,
      ports,
    };
    let swapped = false;
    let appPid: number | null = null;
    let sealHeld = false;
    const releaseSeal = async (): Promise<void> => {
      if (!sealHeld) return;
      sealHeld = false;
      await liftRunnerSeal(ports, stack, runnerPid);
    };

    try {
      const stoppedPids = new Set<number>();
      for (const app of await ports.listBundleApps(stack.bundleId)) {
        if (!app.executable.startsWith(ownPrefix)) continue;
        const stopped = await stopThroughGate(app.pid, stopConfig, () => {
          sealHeld = true;
        });
        if (!stopped) {
          await releaseSeal();
          return { mode: 'bundle', exitCode: 1, appPid: null, staged, swapped: false };
        }
        stoppedPids.add(app.pid);
      }

      if (staged) {
        const swapResult = await swapAppBundle(appPath, ports.swap);
        if (swapResult.status !== 'no-staged')
          for (const failure of swapResult.launchServicesFailures)
            ports.log(describeLaunchServicesFailure(failure));
        if (swapResult.status === 'swapped') swapped = true;
        else if (swapResult.status === 'rolled-back')
          ports.log(
            `the new build did not take the bundle's place; ${stack.productName} opens from the previous bundle`,
          );
      }

      const appStat = await lstatOrNull(appPath);
      if (appStat === null || !appStat.isDirectory()) {
        throw new DesktopDevError(
          'DEV_BUNDLE_MISSING',
          `There is no bundle of ${stack.productName} to open: ${appPath}`,
        );
      }

      if (fifoWriter !== null) {
        await fifoWriter.assertReaderAlive();
      }
      await ports.openBundle({ appPath, nativeLogFifo });

      const startDeadline = ports.now() + startTimeoutMs;
      while (ports.now() <= startDeadline) {
        const running = await ports.listBundleApps(stack.bundleId);
        const match = running.find(
          (entry) => entry.executable === executablePath && !stoppedPids.has(entry.pid),
        );
        if (match !== undefined) {
          appPid = match.pid;
          break;
        }
        await ports.sleep(100);
      }

      if (appPid === null) {
        throw new DesktopDevError(
          'DEV_BUNDLE_START_TIMEOUT',
          `${stack.productName} did not start within ${startTimeoutMs} ms`,
        );
      }

      ports.log(`${stack.productName} runs: pid ${appPid}, ${appPath}`);
      await releaseSeal();
    } catch (error) {
      await releaseSeal();
      throw error;
    }

    let stopping = false;
    let shutdownExitCode = 0;
    let stopPromise: Promise<void> | null = null;

    const handleShutdown = (trigger: string): void => {
      if (stopping) return;
      stopping = true;
      ports.log(
        `shutdown requested (${trigger}); stopping ${stack.productName} (pid ${appPid})`,
      );
      stopPromise = (async () => {
        let shutdownSealed = false;
        try {
          const stopped = await stopThroughGate(appPid, stopConfig, () => {
            shutdownSealed = true;
          });
          if (!stopped) shutdownExitCode = 1;
        } finally {
          if (shutdownSealed) await liftRunnerSeal(ports, stack, runnerPid);
        }
      })();
    };

    const signalListeners: readonly ['SIGTERM' | 'SIGINT' | 'SIGHUP', () => void][] =
      SHUTDOWN_SIGNALS.map((sig) => [sig, () => handleShutdown(sig)]);
    if (installSignals) {
      for (const [signalName, listener] of signalListeners) {
        process.on(signalName, listener);
      }
    }
    const onAbort = () => handleShutdown('abort');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    /*
     * The watcher starts after the listeners: a signal that arrived between the two ended the
     * runner by the default action, with the app it started left running outside the gate.
     */
    const watcher = ports.spawnParentExitWatcher(runnerPid, appPid);

    try {
      while (!stopping && ports.isPidAlive(appPid)) {
        if (options.signal?.aborted) {
          handleShutdown('abort');
          break;
        }
        await ports.sleep(250);
      }
      if (stopPromise !== null) await stopPromise;
    } finally {
      watcher.stop();
      options.signal?.removeEventListener('abort', onAbort);
      if (installSignals) {
        for (const [signalName, listener] of signalListeners) {
          process.off(signalName, listener);
        }
      }
    }

    ports.log(`${stack.productName} ended`);
    return { mode: 'bundle', exitCode: shutdownExitCode, appPid, staged, swapped };
  } finally {
    fifoWriter?.close();
    fifoWriter = null;
    removeEpipeGuards();
  }
}
