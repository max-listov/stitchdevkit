import { realpathSync } from 'node:fs';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import { orNullWhenAbsentSync } from '../../../src/fs-presence.ts';
import {
  type AppProcess,
  bundleOfExecutable,
  listAppProcessesByBundleId,
  listProcessTable,
  type ProcessTableEntry,
} from './app-process.ts';
import {
  DEFAULT_STOP_GRACE_MS,
  defaultSignalPid,
  stopPidGracefully,
} from './bundle-runner-lifecycle.ts';
import type { DesktopDevStack } from './contract.ts';
import { type DesktopDevError, isDesktopDevError } from './errors.ts';
import type { DevFact } from './events.ts';
import { processGone } from './leader.ts';
import {
  awaitDesktopDevRestart,
  DEV_RESTART_WAIT_MS,
  type RestartGateProbes,
} from './restart-gate.ts';

export interface AppSurvivorPorts {
  readonly listBundleApps?: (bundleId: string) => Promise<readonly AppProcess[]>;
  readonly listProcesses?: () => Promise<readonly ProcessTableEntry[]>;
  readonly signalPid?: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly isPidGone?: (pid: number) => Promise<boolean>;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface SettleSurvivingAppsOptions {
  readonly holderPid?: number;
  readonly gateWaitMs?: number;
  readonly stopGraceMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly gateProbes: RestartGateProbes;
  readonly log: (message: string) => void;
  readonly record?: (
    fact: Pick<DevFact, 'type' | 'code' | 'recovery'> & {
      readonly reason?: string;
      readonly metrics?: Readonly<Record<string, number>>;
    },
  ) => void;
  readonly ports?: AppSurvivorPorts;
}

export interface AppSurvivorReport {
  readonly survivors: readonly AppProcess[];
  readonly runners: readonly ProcessTableEntry[];
  readonly stoppedPids: readonly number[];
  readonly keptPids: readonly number[];
  readonly psSnapshot: string;
  readonly gateRefusal?: DesktopDevError;
}

function canonicalOrResolved(targetPath: string): string {
  const normalized = path.resolve(targetPath);
  return orNullWhenAbsentSync(() => realpathSync(normalized)) ?? normalized;
}

function repoPrefixes(repositoryRoot: string): string[] {
  const normalized = path.resolve(repositoryRoot);
  const canonical = canonicalOrResolved(normalized);
  const prefixes = new Set<string>([
    normalized.endsWith(path.sep) ? normalized : `${normalized}${path.sep}`,
    canonical.endsWith(path.sep) ? canonical : `${canonical}${path.sep}`,
  ]);
  return [...prefixes];
}

function isInsideRepository(targetPath: string, prefixes: readonly string[]): boolean {
  const normalized = path.resolve(targetPath);
  const canonical = orNullWhenAbsentSync(() => realpathSync(normalized));
  const candidate = canonical ?? normalized;
  return prefixes.some((prefix) => candidate.startsWith(prefix));
}

function isOwnBundleSurvivor(
  app: AppProcess,
  stack: DesktopDevStack,
  prefixes: readonly string[],
): boolean {
  const bundle = bundleOfExecutable(app.executable);
  if (bundle === null) return false;
  if (!isInsideRepository(bundle, prefixes)) return false;
  return app.executable.endsWith(`/Contents/MacOS/${stack.executableName}`);
}

function formatPsLine(row: ProcessTableEntry): string {
  return `pid=${row.pid} ppid=${row.ppid} pgid=${row.pgid} ${row.command}`;
}

function findRelatedRunners(
  rows: readonly ProcessTableEntry[],
  stack: DesktopDevStack,
  survivorPids: ReadonlySet<number>,
  prefixes: readonly string[],
): ProcessTableEntry[] {
  return rows.filter((row) => {
    if (survivorPids.has(row.pid)) return false;
    const cmd = row.command;
    if (!prefixes.some((prefix) => cmd.includes(prefix))) return false;
    return (
      cmd.includes(stack.binaryName) ||
      cmd.includes('dev-bundle') ||
      cmd.includes('bundle-runner')
    );
  });
}

function buildPsSnapshot(
  survivors: readonly AppProcess[],
  rows: readonly ProcessTableEntry[],
  runners: readonly ProcessTableEntry[],
): string {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const survivorLines = survivors.map((app) => {
    const row = byPid.get(app.pid);
    return row ? formatPsLine(row) : `pid=${app.pid} ${app.executable}`;
  });
  const runnerLines = runners.map(formatPsLine);
  const parts = [`survivors: ${survivorLines.join('; ')}`];
  if (runnerLines.length > 0) {
    parts.push(`runners: ${runnerLines.join('; ')}`);
  }
  return parts.join(' | ');
}

/**
 * Detect own-repository desktop app processes that outlived a retired process group, record a
 * `DEV_APP_OUTLIVED_GROUP` fact with a `ps` snapshot of survivors and runners, and close them
 * through the restart gate before the owner starts a new group.
 */
export async function settleSurvivingBundleApps(
  stack: DesktopDevStack,
  options: SettleSurvivingAppsOptions,
): Promise<AppSurvivorReport> {
  const ports = options.ports ?? {};
  const listBundleApps =
    ports.listBundleApps ??
    ((bundleId: string) => listAppProcessesByBundleId(bundleId, { env: options.env }));
  const listProcesses = ports.listProcesses ?? (() => listProcessTable(options.env));
  const signalPid = ports.signalPid ?? defaultSignalPid;
  const isPidAlive = ports.isPidAlive ?? isProcessRunning;
  const isPidGone =
    ports.isPidGone ?? ((pid: number) => processGone(pid, { env: options.env }));
  const now = ports.now ?? (() => performance.now());
  const sleep = ports.sleep ?? ((ms: number) => sleepAbortable(ms));
  const holderPid = options.holderPid ?? process.pid;
  const gateWaitMs = options.gateWaitMs ?? DEV_RESTART_WAIT_MS;
  const stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;

  const prefixes = repoPrefixes(stack.repositoryRoot);
  const running = await listBundleApps(stack.bundleId);
  const survivors = running.filter((app) => isOwnBundleSurvivor(app, stack, prefixes));
  if (survivors.length === 0) {
    return {
      survivors: [],
      runners: [],
      stoppedPids: [],
      keptPids: [],
      psSnapshot: '',
    };
  }

  let rows: readonly ProcessTableEntry[] = [];
  try {
    rows = await listProcesses();
  } catch (error) {
    options.log(
      `process snapshot for surviving apps failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const survivorPids = new Set(survivors.map((app) => app.pid));
  const runners = findRelatedRunners(rows, stack, survivorPids, prefixes);
  const psSnapshot = buildPsSnapshot(survivors, rows, runners);

  options.log(
    `DEV_APP_OUTLIVED_GROUP: ${survivors.length} surviving ${stack.productName} process(es) outlived the previous group (${psSnapshot})`,
  );

  const stoppedPids: number[] = [];
  const keptPids: number[] = [];
  let gateRefusal: DesktopDevError | undefined;
  let sealed = false;
  let stopFailed = false;
  const onRestartWait = (error: Error): void =>
    options.log(
      `waiting for restart gate before stopping surviving app(s): ${error.message}`,
    );

  try {
    let gateOpened = false;
    try {
      const outcome = await awaitDesktopDevRestart(
        {
          holder: holderPid,
          waitMs: gateWaitMs,
          now,
          sleep,
          onWait: onRestartWait,
        },
        options.gateProbes,
      );
      if (outcome === 'sealed') sealed = true;
      gateOpened = true;
    } catch (error) {
      if (!isDesktopDevError(error, 'DEV_RESTART_WORK_ACTIVE')) {
        stopFailed = true;
        throw error;
      }
      gateRefusal = error;
      for (const survivor of survivors) {
        options.log(
          `kept surviving ${stack.productName} (pid ${survivor.pid}): restart gate did not open (${error.message})`,
        );
        keptPids.push(survivor.pid);
      }
    }

    if (gateOpened) {
      for (const survivor of survivors) {
        const stopped = await stopPidGracefully(
          survivor.pid,
          `surviving ${stack.productName}`,
          stopGraceMs,
          {
            isPidAlive,
            isPidGone,
            signalPid,
            now,
            sleep,
            log: options.log,
          },
        );
        if (stopped) {
          stoppedPids.push(survivor.pid);
        } else {
          keptPids.push(survivor.pid);
        }
      }
    }
  } catch (error) {
    stopFailed = true;
    throw error;
  } finally {
    if (sealed) {
      try {
        await options.gateProbes.lift(holderPid);
      } catch (error) {
        options.log(
          `restart seal lift after survivor settlement failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    options.record?.({
      type: 'stage_failed',
      code: 'DEV_APP_OUTLIVED_GROUP',
      recovery: !stopFailed && keptPids.length === 0 ? 'retried' : 'none',
      reason: psSnapshot,
      metrics: {
        survivors: survivors.length,
        stopped: stoppedPids.length,
        kept: keptPids.length,
        runners: runners.length,
      },
    });
  }

  return {
    survivors,
    runners,
    stoppedPids,
    keptPids,
    psSnapshot,
    ...(gateRefusal === undefined ? {} : { gateRefusal }),
  };
}
