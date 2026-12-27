import { isProcessRunning } from 'stitchkit/process';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import {
  type AppProcess,
  listAppProcessesByBundleId,
  listProcessTable,
} from './app-process.ts';
import type { DesktopDevStack } from './contract.ts';
import { DesktopDevError } from './errors.ts';
import {
  createDesktopDevManagerDriver,
  type DesktopDevManagerDriver,
  type ManagerStatus,
} from './manager.ts';
import { diagnoseOwnerFailure } from './owner-failure.ts';
import {
  type BuildActivityStatus,
  DEFAULT_READINESS_LIMITS,
  inspectBuildActivity,
  type ReadinessLimits,
  readDevOverlayUrl,
  readLogTail,
  waitForDesktopDevReady,
} from './readiness.ts';
import {
  awaitDesktopDevRestart,
  createRestartGateProbes,
  type RestartGateOutcome,
  type RestartGateProbes,
} from './restart-gate.ts';
import { inspectSingleInstance, type SingleInstanceState } from './single-instance.ts';
import {
  DEFAULT_DEV_SERVER_PROBE_TIMEOUT_MS,
  type DevServerHttpProbeResult,
  httpProbeDevServer,
} from './vite-probe.ts';

const DEFAULT_SEAL_WAIT_MS = 60_000;
const DEFAULT_STOP_WAIT_MS = 30_000;

export interface DesktopDevControlPorts {
  readonly manager?: DesktopDevManagerDriver;
  readonly appPids?: () => Promise<readonly number[]>;
  readonly listBundleApps?: (bundleId: string) => Promise<readonly AppProcess[]>;
  readonly url?: () => Promise<string | null>;
  readonly probeServer?: (url: string) => Promise<DevServerHttpProbeResult>;
  readonly buildActivity?: () => Promise<BuildActivityStatus>;
  readonly singleInstance?: () => Promise<SingleInstanceState>;
  readonly gateProbes?: RestartGateProbes;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (message: string) => void;
}

export interface DesktopDevControlOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly probeTimeoutMs?: number;
  readonly readinessLimits?: ReadinessLimits;
  readonly sealWaitMs?: number;
  readonly stopWaitMs?: number;
  readonly holderPid?: number;
  readonly ports?: DesktopDevControlPorts;
}

export interface DesktopDevActionOptions {
  readonly force?: boolean;
  readonly waitSeconds?: number;
}

export interface DesktopDevUpResult {
  readonly alreadyUp: boolean;
  readonly action: 'none' | 'restarted' | 'recreated';
  readonly appPid: number;
  readonly url: string;
  readonly elapsedMs: number;
}

export interface DesktopDevRestartResult {
  readonly action: 'restarted' | 'recreated';
  readonly appPid: number;
  readonly url: string;
  readonly elapsedMs: number;
}

export interface DesktopDevStopResult {
  readonly stopped: true;
  readonly gateOutcome: RestartGateOutcome;
}

export interface DesktopDevStatus {
  readonly manager: ManagerStatus;
  readonly ownerFailure?: string | null;
  readonly appPids: readonly number[];
  readonly runtime: string | null;
  readonly devServer: {
    readonly url: string | null;
    readonly probe: DevServerHttpProbeResult | null;
  };
  readonly singleInstance: SingleInstanceState;
  readonly siblingApps: readonly string[];
  readonly logFile: string;
}

export interface DesktopDevControl {
  up(options?: DesktopDevActionOptions): Promise<DesktopDevUpResult>;
  restart(options?: DesktopDevActionOptions): Promise<DesktopDevRestartResult>;
  stop(options?: DesktopDevActionOptions): Promise<DesktopDevStopResult>;
  status(): Promise<DesktopDevStatus>;
  persist(): Promise<void>;
}

/** Format a 3-state dev server probe result into a clear operator line. */
export function formatDevServerProbe(
  url: string | null,
  probe: DevServerHttpProbeResult | null,
): string {
  if (url === null) return 'no run yet';
  if (probe === null) return `${url} not probed`;
  if (probe.status === 'answered') {
    return `${url} answered ${probe.httpStatus} in ${(probe.elapsedMs / 1_000).toFixed(1)} s`;
  }
  if (probe.status === 'refused') {
    return `${url} connection refused`;
  }
  return `${url} silent (${(probe.elapsedMs / 1_000).toFixed(1)} s timeout)`;
}

/** Format a `DesktopDevStatus` snapshot as aligned human-readable lines. */
export function formatDesktopDevStatus(
  status: DesktopDevStatus,
  productName?: string,
): string {
  const socketDescription =
    status.singleInstance.listener === null
      ? status.singleInstance.exists
        ? 'file left behind; nobody listens'
        : 'absent'
      : `listened by pid ${status.singleInstance.listener}`;
  const lines = [
    `manager:  ${status.manager.summary}`,
    ...(status.ownerFailure ? [`failing:  ${status.ownerFailure}`] : []),
    `app:      ${status.appPids.length === 0 ? 'not running' : status.appPids.map((pid) => `pid ${pid}`).join(', ')}`,
    `runtime:  ${status.runtime ?? 'down'}`,
    `vite:     ${formatDevServerProbe(status.devServer.url, status.devServer.probe)}`,
    `socket:   ${status.singleInstance.path} ${socketDescription}`,
    `siblings: ${status.siblingApps.length > 0 ? status.siblingApps.join(', ') : 'none'}`,
    `log:      ${status.logFile}`,
  ];
  if (status.appPids.length > 0 && status.siblingApps.length > 0) {
    lines.push(
      `warning:  ${productName ?? 'desktop app'} and ${status.siblingApps.join(', ')} run together`,
    );
  }
  return lines.join('\n');
}

async function resolveStackUrl(stack: DesktopDevStack): Promise<string | null> {
  if (typeof stack.viteUrl === 'function') {
    const resolved = await stack.viteUrl();
    if (resolved !== null) return resolved;
  }
  if (stack.viteUrlOverlayPath !== undefined) {
    const overlayUrl = await readDevOverlayUrl(stack.viteUrlOverlayPath);
    if (overlayUrl !== null) return overlayUrl;
  }
  return typeof stack.viteUrl === 'string' ? stack.viteUrl : null;
}

async function resolveRuntimeSummary(
  stack: DesktopDevStack,
  appPid: number | null,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  if (appPid === null) return null;
  if (stack.inspectRuntime !== undefined) {
    return await stack.inspectRuntime(appPid);
  }
  if (stack.runtimeProcessMatcher !== undefined) {
    const rows = await listProcessTable(env);
    const match = rows.find((row) => stack.runtimeProcessMatcher?.(row, appPid) === true);
    return match === undefined ? null : `pid ${match.pid}`;
  }
  return null;
}

/**
 * Create the high-level controller (`up`, `restart`, `stop`, `status`, `persist`) for a declared
 * desktop-dev stack. Both `up` and `restart` filter pre-restart app PIDs out of readiness checks
 * so a lingering old process never triggers a false ready verdict.
 */
export function createDesktopDevControl(
  stack: DesktopDevStack,
  options?: DesktopDevControlOptions,
): DesktopDevControl {
  const resolvedOptions: DesktopDevControlOptions = options ?? {};
  const ports = resolvedOptions.ports ?? {};
  const probeTimeoutMs =
    resolvedOptions.probeTimeoutMs ?? DEFAULT_DEV_SERVER_PROBE_TIMEOUT_MS;
  const readinessLimits = resolvedOptions.readinessLimits ?? DEFAULT_READINESS_LIMITS;
  const sealWaitMs = resolvedOptions.sealWaitMs ?? DEFAULT_SEAL_WAIT_MS;
  const stopWaitMs = resolvedOptions.stopWaitMs ?? DEFAULT_STOP_WAIT_MS;
  const holderPid = resolvedOptions.holderPid ?? process.pid;
  const now = ports.now ?? (() => performance.now());
  const sleep = ports.sleep ?? ((ms) => sleepAbortable(ms));
  const isPidAlive = ports.isPidAlive ?? isProcessRunning;
  const log = ports.log ?? ((message) => console.error(`[desktop-dev] ${message}`));

  const manager =
    ports.manager ??
    createDesktopDevManagerDriver(stack.manager, {
      cwd: stack.repositoryRoot,
      env: resolvedOptions.env,
    });
  const listBundleApps =
    ports.listBundleApps ??
    ((bundleId) => listAppProcessesByBundleId(bundleId, { env: resolvedOptions.env }));
  const executableSuffix = `/Contents/MacOS/${stack.executableName}`;
  const readAppPids =
    ports.appPids ??
    (async () =>
      (await listBundleApps(stack.bundleId))
        .filter((entry) => entry.executable.endsWith(executableSuffix))
        .map((entry) => entry.pid));
  const readUrl = ports.url ?? (() => resolveStackUrl(stack));
  const probeServer =
    ports.probeServer ?? ((url) => httpProbeDevServer(url, probeTimeoutMs));
  const readBuildActivity =
    ports.buildActivity ??
    (() =>
      inspectBuildActivity({
        groupFile: stack.groupFile,
        cargoLockFiles: stack.cargoLockFiles,
        env: resolvedOptions.env,
      }));
  const readSingleInstance =
    ports.singleInstance ??
    (() =>
      inspectSingleInstance(stack.singleInstanceSocketPath, {
        env: resolvedOptions.env,
      }));
  const gateProbes =
    ports.gateProbes ??
    createRestartGateProbes({
      sealDirectory: stack.restartGate.sealDirectory,
      appRunning: async () => (await readAppPids()).length > 0,
      ...(stack.restartGate.activeWork === undefined
        ? {}
        : { activeWork: stack.restartGate.activeWork }),
    });

  async function passGate(action: DesktopDevActionOptions): Promise<RestartGateOutcome> {
    const outcome = await awaitDesktopDevRestart(
      {
        force: action.force === true,
        holder: holderPid,
        waitMs: (action.waitSeconds ?? 0) * 1_000,
        now,
        sleep,
        onWait: (error) => log(`waiting for active work to finish: ${error.message}`),
      },
      gateProbes,
    );
    log(`restart gate: ${outcome}`);
    return outcome;
  }

  async function liftSealAfterOldAppsExit(
    previousAppPids: readonly number[],
  ): Promise<void> {
    const deadline = now() + sealWaitMs;
    while (previousAppPids.some((pid) => isPidAlive(pid)) && now() < deadline) {
      await sleep(250);
    }
    const lingering = previousAppPids.filter((pid) => isPidAlive(pid));
    if (lingering.length > 0) {
      log(
        `previous app pid(s) ${lingering.join(', ')} still running; seal stays active until this process exits`,
      );
      return;
    }
    await gateProbes.lift(holderPid);
  }

  async function waitUntilReady(
    startedAt: number,
    excludeAppPids: readonly number[],
  ): Promise<{
    readonly appPid: number;
    readonly url: string;
    readonly elapsedMs: number;
  }> {
    const result = await waitForDesktopDevReady(
      {
        appPids: readAppPids,
        url: readUrl,
        probeServer,
        buildActivity: readBuildActivity,
        now,
        sleep,
        log,
      },
      { limits: readinessLimits, excludeAppPids },
    );
    if (!result.ready) {
      const tail = await readLogTail(stack.logFile);
      throw new DesktopDevError('DEV_NOT_READY', `not ready: ${result.reason}\n${tail}`);
    }
    return {
      appPid: result.appPid,
      url: result.url,
      elapsedMs: Math.max(0, now() - startedAt),
    };
  }

  async function listSiblingApps(): Promise<string[]> {
    const found: string[] = [];
    for (const variant of stack.otherVariants) {
      const suffix = `/Contents/MacOS/${variant.executableName ?? variant.productName}`;
      const processes = await listBundleApps(variant.bundleId);
      const match = processes.find((entry) => entry.executable.endsWith(suffix));
      if (match !== undefined) {
        found.push(`${variant.productName} pid ${match.pid}`);
      }
    }
    if (stack.siblingApps !== undefined) {
      for (const extra of await stack.siblingApps()) found.push(extra);
    }
    return found;
  }

  async function restartManagerUnderSeal(
    action: DesktopDevActionOptions,
    previousAppPids: readonly number[],
  ): Promise<'restarted' | 'recreated'> {
    const gateOutcome = await passGate(action);
    const sealed = gateOutcome === 'sealed';
    let restartAction: 'restarted' | 'recreated';
    try {
      restartAction = await manager.restart();
      log(`${restartAction} ${manager.name}`);
      if (sealed) await liftSealAfterOldAppsExit(previousAppPids);
    } catch (error) {
      if (sealed) {
        try {
          await gateProbes.lift(holderPid);
        } catch (liftError) {
          log(`restart seal lift failed: ${String(liftError)}`);
        }
      }
      throw error;
    }
    return restartAction;
  }

  return {
    async up(action?: DesktopDevActionOptions): Promise<DesktopDevUpResult> {
      const resolvedAction: DesktopDevActionOptions = action ?? {};
      const startedAt = now();
      const [managerState, currentAppPids, currentUrl] = await Promise.all([
        manager.status(),
        readAppPids(),
        readUrl(),
      ]);
      const probe = currentUrl === null ? null : await probeServer(currentUrl);
      if (
        managerState.online &&
        currentAppPids.length > 0 &&
        currentUrl !== null &&
        probe?.status === 'answered'
      ) {
        log(`${manager.name} is already up`);
        await manager.persist();
        const firstPid = currentAppPids[0];
        if (firstPid === undefined) {
          throw new DesktopDevError('DEV_NOT_READY', 'app PID disappeared during up');
        }
        return {
          alreadyUp: true,
          action: 'none',
          appPid: firstPid,
          url: currentUrl,
          elapsedMs: Math.max(0, now() - startedAt),
        };
      }
      const previousAppPids = [...currentAppPids];
      const restartAction = await restartManagerUnderSeal(
        resolvedAction,
        previousAppPids,
      );
      const ready = await waitUntilReady(startedAt, previousAppPids);
      await manager.persist();
      return {
        alreadyUp: false,
        action: restartAction,
        appPid: ready.appPid,
        url: ready.url,
        elapsedMs: ready.elapsedMs,
      };
    },

    async restart(action?: DesktopDevActionOptions): Promise<DesktopDevRestartResult> {
      const resolvedAction: DesktopDevActionOptions = action ?? {};
      const startedAt = now();
      const previousAppPids = [...(await readAppPids())];
      const restartAction = await restartManagerUnderSeal(
        resolvedAction,
        previousAppPids,
      );
      const ready = await waitUntilReady(startedAt, previousAppPids);
      await manager.persist();
      return {
        action: restartAction,
        appPid: ready.appPid,
        url: ready.url,
        elapsedMs: ready.elapsedMs,
      };
    },

    async stop(action?: DesktopDevActionOptions): Promise<DesktopDevStopResult> {
      const resolvedAction: DesktopDevActionOptions = action ?? {};
      const gateOutcome = await passGate(resolvedAction);
      try {
        await manager.stop();
        await manager.persist();
        const deadline = now() + stopWaitMs;
        while ((await readAppPids()).length > 0 && now() < deadline) {
          await sleep(500);
        }
        const remaining = await readAppPids();
        if (remaining.length > 0) {
          throw new DesktopDevError(
            'DEV_STOP_APP_STILL_RUNNING',
            `${manager.name} stopped, but ${stack.productName} still runs: pid ${remaining.join(', ')}`,
          );
        }
        return { stopped: true, gateOutcome };
      } finally {
        if (gateOutcome === 'sealed') await gateProbes.lift(holderPid);
      }
    },

    async status(): Promise<DesktopDevStatus> {
      const [managerState, appPids, url, singleInstance, siblingApps] = await Promise.all(
        [
          manager.status(),
          readAppPids(),
          readUrl(),
          readSingleInstance(),
          listSiblingApps(),
        ],
      );
      const probe = url === null ? null : await probeServer(url);
      const runtime = await resolveRuntimeSummary(
        stack,
        appPids[0] ?? null,
        resolvedOptions.env,
      );
      const entryPresent =
        managerState.entryPresent ??
        !(
          managerState.summary === 'down' ||
          managerState.summary.startsWith('down;') ||
          managerState.summary.endsWith(' unloaded')
        );
      const ownerFailure =
        !managerState.online && entryPresent
          ? (
              await diagnoseOwnerFailure({
                ownerLogFile: stack.logFile,
                managerErrLogFile: managerState.errLogPath ?? null,
              })
            ).summary
          : null;
      return {
        manager: managerState,
        ownerFailure,
        appPids,
        runtime,
        devServer: { url, probe },
        singleInstance,
        siblingApps,
        logFile: stack.logFile,
      };
    },

    async persist(): Promise<void> {
      await manager.persist();
    },
  };
}
