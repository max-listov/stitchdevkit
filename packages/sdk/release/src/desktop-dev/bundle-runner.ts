import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  currentProcessEnvironment,
  runFiniteCommand,
} from '../../../src/command.ts';
import { isMissing, lstatOrNull } from '../../../src/fs-presence.ts';
import { errnoCodeOf, processAlive } from '../../../src/os-errno.ts';
import { type AppProcess, listAppProcessesByBundleId } from './app-process.ts';
import {
  type BundleStageToolPorts,
  defaultBundleStageToolPorts,
  stageBundleBuild,
} from './bundle-stage.ts';
import { type BundleSwapPorts, swapAppBundle } from './bundle-swap.ts';
import type { DesktopDevStack } from './contract.ts';
import { DesktopDevError } from './errors.ts';
import { processGone } from './leader.ts';
import {
  awaitDesktopDevRestart,
  createRestartGateProbes,
  DEV_RESTART_WAIT_MS,
  type RestartGateOutcome,
  type RestartGateProbes,
} from './restart-gate.ts';
import { liftRestartSeal } from './restart-seal.ts';

const OPEN_TIMEOUT_MS = 60_000;
const OPEN_MAX_BYTES = 1024 * 1024;
const DEFAULT_STOP_GRACE_MS = 10_000;
const DEFAULT_START_TIMEOUT_MS = 10_000;
const PASSTHROUGH_TIMEOUT_MS = 30 * 60 * 1_000;
const SHUTDOWN_SIGNALS: readonly ('SIGTERM' | 'SIGINT' | 'SIGHUP')[] = [
  'SIGTERM',
  'SIGINT',
  'SIGHUP',
];

export interface BundleRunnerWatcherHandle {
  stop(): void;
}

export interface BundleRunnerPorts extends Partial<BundleStageToolPorts> {
  readonly listBundleApps?: (bundleId: string) => Promise<readonly AppProcess[]>;
  readonly openBundle?: (options: {
    readonly appPath: string;
    readonly nativeLogFifo: string | null;
  }) => Promise<void>;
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

function spawnDetachedParentExitWatcher(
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

interface ResolvedRunnerPorts {
  readonly stageTools: BundleStageToolPorts;
  readonly listBundleApps: (bundleId: string) => Promise<readonly AppProcess[]>;
  readonly openBundle: (options: {
    readonly appPath: string;
    readonly nativeLogFifo: string | null;
  }) => Promise<void>;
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
  return {
    stageTools: defaultBundleStageToolPorts(env, overrides),
    listBundleApps,
    openBundle:
      overrides.openBundle ??
      (async ({ appPath, nativeLogFifo }) => {
        const argv: [string, ...string[]] =
          nativeLogFifo === null
            ? ['open', appPath]
            : ['open', '--stdout', nativeLogFifo, '--stderr', nativeLogFifo, appPath];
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
      }),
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
    signalPid:
      overrides.signalPid ??
      ((pid, signal) => {
        try {
          process.kill(pid, signal);
        } catch (error) {
          if (errnoCodeOf(error) !== 'ESRCH') throw error;
        }
      }),
    isPidAlive: overrides.isPidAlive ?? processAlive,
    isPidGone: overrides.isPidGone ?? ((pid) => processGone(pid, { env })),
    spawnParentExitWatcher:
      overrides.spawnParentExitWatcher ??
      ((runnerPid, appPid) => spawnDetachedParentExitWatcher(runnerPid, appPid, env)),
    now: overrides.now ?? (() => performance.now()),
    sleep: overrides.sleep ?? ((ms) => sleepAbortable(ms)),
    log: overrides.log ?? ((message) => console.error(`[desktop-dev-bundle] ${message}`)),
    ...(overrides.swap === undefined ? {} : { swap: overrides.swap }),
  };
}

async function stopPidGracefully(
  pid: number,
  graceMs: number,
  ports: ResolvedRunnerPorts,
): Promise<void> {
  if (!ports.isPidAlive(pid)) return;
  ports.signalPid(pid, 'SIGTERM');
  const deadline = ports.now() + graceMs;
  while (ports.now() < deadline) {
    if (await ports.isPidGone(pid)) return;
    await ports.sleep(100);
  }
  if (!(await ports.isPidGone(pid))) {
    ports.signalPid(pid, 'SIGKILL');
  }
}

async function stopThroughGate(
  pid: number,
  config: {
    readonly runnerPid: number;
    readonly gateWaitMs: number;
    readonly stopGraceMs: number;
    readonly productName: string;
    readonly ports: ResolvedRunnerPorts;
  },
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
  if (outcome === 'sealed') onSealed();
  await stopPidGracefully(pid, config.stopGraceMs, ports);
  return true;
}

async function liftRunnerSeal(
  ports: ResolvedRunnerPorts,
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

async function resolveDebugDir(binaryPath: string): Promise<string> {
  const rawDir = path.dirname(path.resolve(binaryPath));
  try {
    return await realpath(rawDir);
  } catch (error) {
    if (isMissing(error)) return rawDir;
    throw error;
  }
}

/**
 * Cargo/desktop runner primitive for staging, signing, swapping, and launching a thin macOS `.app`
 * bundle through LaunchServices while respecting the restart gate and preserving rollback safety.
 */
export async function runDesktopDevBundle(
  stack: DesktopDevStack,
  options: RunDesktopDevBundleOptions,
): Promise<RunDesktopDevBundleResult> {
  const args = options.args ?? [];
  const ports = resolveRunnerPorts(stack, options.env, options.ports ?? {});
  const runnerPid = options.runnerPid ?? process.pid;
  const gateWaitMs = options.gateWaitMs ?? DEV_RESTART_WAIT_MS;
  const stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;

  if (path.basename(options.binaryPath) !== stack.binaryName) {
    const exitCode = await ports.runPassthrough(options.binaryPath, args);
    return { mode: 'passthrough', exitCode, appPid: null, staged: false, swapped: false };
  }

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

    const envSource = options.env ?? currentProcessEnvironment();
    const candidateFifo = envSource[stack.nativeLogEnvVar];
    const nativeLogFifo =
      candidateFifo !== undefined &&
      candidateFifo.length > 0 &&
      (await lstatOrNull(candidateFifo))?.isFIFO()
        ? candidateFifo
        : null;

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

  const watcher = ports.spawnParentExitWatcher(runnerPid, appPid);
  let stopping = false;
  let shutdownExitCode = 0;
  let stopPromise: Promise<void> | null = null;

  const handleShutdown = (): void => {
    if (stopping) return;
    stopping = true;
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

  const installSignals = options.installSignalHandlers !== false;
  if (installSignals) {
    for (const signalName of SHUTDOWN_SIGNALS) process.on(signalName, handleShutdown);
  }
  const onAbort = () => handleShutdown();
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (!stopping && ports.isPidAlive(appPid)) {
      if (options.signal?.aborted) {
        handleShutdown();
        break;
      }
      await ports.sleep(250);
    }
    if (stopPromise !== null) await stopPromise;
  } finally {
    watcher.stop();
    options.signal?.removeEventListener('abort', onAbort);
    if (installSignals) {
      for (const signalName of SHUTDOWN_SIGNALS) process.off(signalName, handleShutdown);
    }
  }

  ports.log(`${stack.productName} ended`);
  return { mode: 'bundle', exitCode: shutdownExitCode, appPid, staged, swapped };
}
