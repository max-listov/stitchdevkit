import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import type { DesktopDevStack } from './contract.ts';
import type { LogFifoWriter } from './log-fifo.ts';
import {
  awaitDesktopDevRestart,
  type RestartGateOutcome,
  type RestartGateProbes,
} from './restart-gate.ts';
import { liftRestartSeal } from './restart-seal.ts';

const OPEN_TIMEOUT_MS = 60_000;
const OPEN_MAX_BYTES = 1024 * 1024;
export const DEFAULT_STOP_GRACE_MS = 10_000;
const POST_SIGKILL_WAIT_CAP_MS = 2_000;

export function defaultSignalPid(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (errnoCodeOf(error) !== 'ESRCH') throw error;
  }
}

export interface BundleRunnerWatcherHandle {
  stop(): void;
}

export interface RunnerStopPorts {
  readonly gateProbes: RestartGateProbes;
  readonly signalPid: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void;
  readonly isPidAlive: (pid: number) => boolean;
  readonly isPidGone: (pid: number) => Promise<boolean>;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (message: string) => void;
}

export interface RunnerStopConfig {
  readonly runnerPid: number;
  readonly gateWaitMs: number;
  readonly stopGraceMs: number;
  readonly productName: string;
  readonly ports: RunnerStopPorts;
}

export async function defaultOpenBundle(
  options: { readonly appPath: string; readonly nativeLogFifo: string | null },
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const argv: [string, ...string[]] =
    options.nativeLogFifo === null
      ? ['open', '-g', options.appPath]
      : [
          'open',
          '-g',
          '--stdout',
          options.nativeLogFifo,
          '--stderr',
          options.nativeLogFifo,
          options.appPath,
        ];
  const outcome = await runFiniteCommand({
    argv,
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: {
      leave: 'LaunchServices opens the desktop bundle asynchronously',
    },
    output: { capture: { maxBytes: OPEN_MAX_BYTES } },
    timeoutMs: OPEN_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0) {
    const stderr = commandText(outcome, 'stderr', {
      trim: true,
      invalid: 'replace',
    });
    throw new Error(
      `open failed (exit ${outcome.exitCode ?? outcome.signal}): ${stderr}`,
    );
  }
}

export function spawnDetachedParentExitWatcher(
  runnerPid: number,
  appPid: number,
  env?: Readonly<Record<string, string | undefined>>,
): BundleRunnerWatcherHandle {
  const script = [
    'const runner = Number(process.argv[1]);',
    'const app = Number(process.argv[2]);',
    'const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === "EPERM"); } };',
    'const stop = async () => {',
    '  if (!alive(app)) return;',
    '  try { process.kill(app, "SIGTERM"); } catch { return; }',
    '  const deadline = Date.now() + 10000;',
    '  while (alive(app) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));',
    '  if (alive(app)) { try { process.kill(app, "SIGKILL"); } catch {} }',
    '};',
    'const main = async () => {',
    '  while (alive(runner) && alive(app)) await new Promise((r) => setTimeout(r, 250));',
    '  if (!alive(runner) && alive(app)) await stop();',
    '};',
    'main().then(() => process.exit(0));',
  ].join('\n');
  const cleanedEnv = ambientEnvironmentWithoutInspector({}, env);
  const watcher = spawn(
    process.execPath,
    ['-e', script, String(runnerPid), String(appPid)],
    {
      detached: true,
      stdio: 'ignore',
      env: cleanedEnv === 'ambient' ? undefined : { ...cleanedEnv.declared },
    },
  );
  // tolerates: detached parent-exit watcher spawn errors must not crash the runner supervising the app directly.
  watcher.on('error', () => undefined);
  watcher.unref();
  return {
    stop() {
      if (watcher.pid === undefined) return;
      try {
        process.kill(watcher.pid, 'SIGTERM');
      } catch (error) {
        if (errnoCodeOf(error) !== 'ESRCH') throw error;
      }
    },
  };
}

/**
 * Wrap runner logging so every decision is written to the owner's write-only log FIFO (when open)
 * and `EPIPE` on a closed parent stdout/stderr pipe never aborts shutdown before stopping the app.
 */
export function createSafeRunnerLogger(
  sink: (message: string) => void,
  getFifoWriter: () => LogFifoWriter | null,
): (message: string) => void {
  return (message: string): void => {
    const fifoWriter = getFifoWriter();
    if (fifoWriter !== null) {
      fifoWriter.writeLine(`[desktop-dev-bundle] ${message}`);
    }
    try {
      sink(message);
    } catch (error) {
      if (errnoCodeOf(error) !== 'EPIPE') throw error;
    }
  };
}

/** Install EPIPE guards on stdio streams for the runner lifetime so closed parent pipes cannot kill shutdown. */
export function installStdioEpipeGuards(): () => void {
  const onPipeError = (error: NodeJS.ErrnoException): void => {
    if (errnoCodeOf(error) !== 'EPIPE') throw error;
  };
  process.stderr.on('error', onPipeError);
  process.stdout.on('error', onPipeError);
  return () => {
    process.stderr.off('error', onPipeError);
    process.stdout.off('error', onPipeError);
  };
}

export async function stopPidGracefully(
  pid: number,
  productName: string,
  graceMs: number,
  ports: Pick<
    RunnerStopPorts,
    'isPidAlive' | 'isPidGone' | 'signalPid' | 'now' | 'sleep' | 'log'
  >,
): Promise<boolean> {
  if (!ports.isPidAlive(pid)) return true;
  ports.log(`sending SIGTERM to ${productName} (pid ${pid})`);
  ports.signalPid(pid, 'SIGTERM');
  const deadline = ports.now() + graceMs;
  while (ports.now() < deadline) {
    if (await ports.isPidGone(pid)) {
      ports.log(`stopped ${productName} (pid ${pid}) after SIGTERM`);
      return true;
    }
    await ports.sleep(100);
  }
  if (await ports.isPidGone(pid)) {
    ports.log(`stopped ${productName} (pid ${pid}) after SIGTERM`);
    return true;
  }
  ports.log(
    `${productName} (pid ${pid}) ignored SIGTERM for ${graceMs} ms; sending SIGKILL`,
  );
  ports.signalPid(pid, 'SIGKILL');
  const killDeadline = ports.now() + Math.min(POST_SIGKILL_WAIT_CAP_MS, graceMs);
  while (ports.now() < killDeadline) {
    if (await ports.isPidGone(pid)) return true;
    await ports.sleep(100);
  }
  return await ports.isPidGone(pid);
}

export async function stopThroughGate(
  pid: number,
  config: RunnerStopConfig,
  onSealed: () => void,
): Promise<boolean> {
  const { ports } = config;
  if (!ports.isPidAlive(pid)) return true;
  let outcome: RestartGateOutcome;
  try {
    outcome = await awaitDesktopDevRestart(
      {
        holder: config.runnerPid,
        waitMs: config.gateWaitMs,
        now: ports.now,
        sleep: ports.sleep,
        onWait: (error) => ports.log(`waiting for restart gate: ${error.message}`),
      },
      ports.gateProbes,
    );
  } catch (error) {
    ports.log(
      `kept ${config.productName} (pid ${pid}): the restart gate did not open (${error instanceof Error ? error.message : String(error)})`,
    );
    return false;
  }
  ports.log(`restart gate opened (${outcome}) for ${config.productName} (pid ${pid})`);
  if (outcome === 'sealed') onSealed();
  await stopPidGracefully(pid, config.productName, config.stopGraceMs, ports);
  return true;
}

export async function liftRunnerSeal(
  ports: RunnerStopPorts,
  stack: DesktopDevStack,
  runnerPid: number,
): Promise<void> {
  try {
    await ports.gateProbes.lift(runnerPid);
  } catch (error) {
    ports.log(
      `the seal of pid ${runnerPid} was not lifted (${error instanceof Error ? error.message : String(error)}); falling back to direct seal removal`,
    );
    liftRestartSeal(stack.restartGate.sealDirectory, runnerPid);
  }
}

export async function resolveDebugDir(binaryPath: string): Promise<string> {
  const rawDir = path.dirname(path.resolve(binaryPath));
  try {
    return await realpath(rawDir);
  } catch (error) {
    if (isMissing(error)) return rawDir;
    throw error;
  }
}
