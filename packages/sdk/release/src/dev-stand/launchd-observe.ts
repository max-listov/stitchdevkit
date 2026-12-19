import { isLaunchdStartingState } from 'stitchkit/service-host';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { statOrNull } from '../../../src/fs-presence.ts';
import {
  extractLogLineTimestamp,
  type HostAppsLogEntry,
} from '../host-apps/log-query.ts';
import type { NodeMemoryPauseSnapshot } from '../run/node-memory-pauses.ts';
import { forEachLaunchdLogLine } from '../supervisor/launchd-log-search.ts';
import {
  inspectLaunchdAgent,
  type LaunchdAgentInspection,
  launchdSnapshotToUnitSnapshot,
  readLaunchdLogTail,
} from '../supervisor/launchd-managed-inspect.ts';
import { parseLaunchdDevStandOwnership } from '../supervisor/launchd-managed-ownership.ts';
import {
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
  resolveDevStandRoleUnit,
} from './contract.ts';
import type { DevStandHostDefaults } from './host-defaults-contract.ts';
import type { DevStandHostDriver, DevStandSystemdUnitSnapshot } from './host-driver.ts';
import {
  devStandLaunchdLogPath,
  devStandLaunchdRolePaths,
  findStaleLaunchdDevStandPlists,
  renderDevStandLaunchdPlan,
  resolveLaunchdDomain,
  rethrowLaunchdRefusal,
} from './launchd-plan.ts';
import { launchdRestarts, readLaunchdStart } from './launchd-start-baseline.ts';
import type {
  DevStandPauseHold,
  DevStandStatusResult,
  LogsDevStandResult,
} from './observe.ts';
import { readBoundedRegularFileNoFollow } from './ownership.ts';
import {
  readDevStandHostOptions,
  resolveDevStandHostIdentity,
  resolveDevStandRoleExecutables,
} from './stand-options.ts';

type LaunchdRoleFileState = DevStandStatusResult['roles'][number]['unitFileState'];

/** Combined macOS LaunchAgent inspection and normalized run/armed snapshots for one role. */
interface LaunchdRoleInspection {
  readonly inspection: LaunchdAgentInspection;
  readonly runSnapshot: DevStandSystemdUnitSnapshot;
  readonly armedSnapshot: DevStandSystemdUnitSnapshot;
}

function attachStartedAtUs(
  snapshot: DevStandSystemdUnitSnapshot,
  startedAt: string | null,
): DevStandSystemdUnitSnapshot {
  if (startedAt === null) return snapshot;
  const parsedMs = Date.parse(startedAt);
  if (!Number.isFinite(parsedMs) || parsedMs <= 0) return snapshot;
  const monotonicUs = Math.round(parsedMs * 1_000);
  return {
    ...snapshot,
    inactiveExitMonotonicUs: monotonicUs,
    activeEnterMonotonicUs: monotonicUs,
  };
}

function armedScheduledSnapshot(
  base: DevStandSystemdUnitSnapshot,
  inspection: LaunchdAgentInspection,
): DevStandSystemdUnitSnapshot {
  if (!inspection.loaded) return base;
  if (inspection.state === 'running') {
    return { ...base, activeState: 'active', subState: 'running', result: 'success' };
  }
  if (isLaunchdStartingState(inspection.state)) {
    return { ...base, activeState: 'activating', subState: 'start' };
  }
  if (
    inspection.lastTerminatingSignal !== undefined &&
    inspection.lastTerminatingSignal !== null
  ) {
    return { ...base, activeState: 'failed', subState: 'failed', result: 'signal' };
  }
  if (
    inspection.jobState === 'spawn failed' ||
    (inspection.lastExitCode !== null && inspection.lastExitCode !== 0)
  ) {
    return { ...base, activeState: 'failed', subState: 'failed', result: 'exit-code' };
  }
  return { ...base, activeState: 'active', subState: 'waiting', result: 'success' };
}

/** Inspect one DEV stand role in macOS `launchd`, returning raw inspection plus run/armed views. */
export async function inspectLaunchdRoleSnapshot(input: {
  readonly declarationId: string;
  readonly role: DevStandRole;
  readonly domain: string;
  readonly driver: DevStandHostDriver;
  readonly plistExists?: boolean;
}): Promise<LaunchdRoleInspection> {
  const paths = devStandLaunchdRolePaths(input.declarationId, input.role, input.driver);
  const exists =
    input.plistExists !== undefined
      ? input.plistExists
      : (await statOrNull(paths.plistPath)) !== null;
  let inspection: LaunchdAgentInspection;
  try {
    inspection = await inspectLaunchdAgent({
      domain: input.domain,
      label: paths.label,
      runLaunchctl: input.driver.runLaunchctl,
      readProcessMetrics: input.driver.readLaunchdProcessMetrics,
    });
  } catch (error) {
    rethrowLaunchdRefusal(error);
  }
  const runSnapshot = attachStartedAtUs(
    launchdSnapshotToUnitSnapshot(
      paths.unit,
      paths.plistPath,
      exists,
      inspection,
      paths.kind,
    ),
    inspection.startedAt,
  );
  const armedSnapshot =
    paths.kind === 'scheduled'
      ? armedScheduledSnapshot(runSnapshot, inspection)
      : runSnapshot;
  return { inspection, runSnapshot, armedSnapshot };
}

/** Inspect multiple DEV stand roles on macOS in parallel, keyed by `role.id`. */
export async function inspectLaunchdRoleSnapshots(input: {
  readonly declaration: DevStandDeclaration;
  readonly roles: readonly DevStandRole[];
  readonly domain: string;
  readonly driver: DevStandHostDriver;
  readonly view: 'run' | 'readiness';
}): Promise<Map<string, DevStandSystemdUnitSnapshot>> {
  const entries = await Promise.all(
    input.roles.map(async (role): Promise<[string, DevStandSystemdUnitSnapshot]> => {
      const inspected = await inspectLaunchdRoleSnapshot({
        declarationId: input.declaration.id,
        role,
        domain: input.domain,
        driver: input.driver,
      });
      const snapshot =
        input.view === 'readiness' ? inspected.armedSnapshot : inspected.runSnapshot;
      return [role.id, snapshot];
    }),
  );
  return new Map(entries);
}

function plistFileStateOf(input: {
  readonly read: Awaited<ReturnType<typeof readBoundedRegularFileNoFollow>>;
  readonly standId: string;
  readonly roleId: string;
  readonly canonicalRepoRoot: string;
  readonly desiredSha256: string;
}): { unitFileState: LaunchdRoleFileState; installedSha256: string | null } {
  if (input.read.status === 'absent') {
    return { unitFileState: 'absent', installedSha256: null };
  }
  if (input.read.status === 'refused') {
    return { unitFileState: 'unsafe', installedSha256: null };
  }
  const installedSha256 = sha256Hex(input.read.bytes);
  const ownership = parseLaunchdDevStandOwnership(input.read.bytes);
  if (
    ownership === null ||
    ownership.id !== input.standId ||
    ownership.role !== input.roleId ||
    ownership.root !== input.canonicalRepoRoot
  ) {
    return { unitFileState: 'foreign', installedSha256 };
  }
  return {
    unitFileState: installedSha256 === input.desiredSha256 ? 'in-sync' : 'drifted',
    installedSha256,
  };
}

/**
 * Inspect live macOS `launchd` state, exact full-file SHA-256 plist drift, stale owned plists,
 * and memory pause snapshot for a DEV stand.
 */
export async function statusLaunchdDevStand(input: {
  readonly declaration: DevStandDeclaration;
  readonly repoRoot: string;
  readonly selectedIds: readonly string[];
  readonly driver: DevStandHostDriver;
  readonly user?: string;
  readonly group?: string;
  readonly allowRoot?: boolean;
  readonly bunPath?: string;
  readonly hostDefaults?: DevStandHostDefaults | null;
  readonly pauseSnapshot: NodeMemoryPauseSnapshot;
  readonly pauseHolds: ReadonlyMap<string, DevStandPauseHold>;
}): Promise<DevStandStatusResult> {
  const { declaration, driver } = input;
  const selectedSet = new Set(input.selectedIds);
  const roleById = new Map(declaration.roles.map((role) => [role.id, role]));
  const options = await readDevStandHostOptions(input, driver);
  const { canonicalRepoRoot } = options;
  const identity = await resolveDevStandHostIdentity(options, driver);
  const resolvedExecutables = await resolveDevStandRoleExecutables({
    roles: declaration.roles,
    canonicalRepoRoot,
    lookup: options.effective,
    driver,
    identity,
    mode: 'observe',
  });
  const desiredPlan = await renderDevStandLaunchdPlan({
    declaration,
    canonicalRepoRoot,
    user: identity.user,
    group: identity.group,
    identity,
    resolvedExecutables,
    driver,
    includeEnvFiles: true,
  });

  const domain = await resolveLaunchdDomain(driver);
  const selectedEntries = desiredPlan.roles.filter((entry) =>
    selectedSet.has(entry.roleId),
  );
  const roles: DevStandStatusResult['roles'] = [];

  for (const entry of selectedEntries) {
    const role = roleById.get(entry.roleId);
    if (role === undefined) continue;
    const read = await readBoundedRegularFileNoFollow(entry.plistPath);
    const { unitFileState, installedSha256 } = plistFileStateOf({
      read,
      standId: declaration.id,
      roleId: entry.roleId,
      canonicalRepoRoot,
      desiredSha256: entry.contentSha256,
    });
    const inspected = await inspectLaunchdRoleSnapshot({
      declarationId: declaration.id,
      role,
      domain,
      driver,
      plistExists: read.status === 'present',
    });
    const live = inspected.runSnapshot;
    const timer =
      entry.kind === 'scheduled'
        ? {
            unit: entry.plistFilename,
            loadState: inspected.armedSnapshot.loadState,
            activeState: inspected.armedSnapshot.activeState,
            subState: inspected.armedSnapshot.subState,
            unitFileState,
            installedSha256,
            desiredSha256: entry.contentSha256,
          }
        : null;

    roles.push({
      roleId: entry.roleId,
      unit: entry.unit,
      loadState: live.loadState,
      activeState: live.activeState,
      subState: live.subState,
      mainPid: live.mainPid,
      memoryCurrentBytes: live.memoryCurrentBytes,
      /* launchd counts every spawn since the job was loaded, DevKit's own kickstarts included. */
      restarts: launchdRestarts(
        inspected.inspection.runs,
        await readLaunchdStart(driver.stateRoot, entry.unit),
      ),
      startedAt: live.mainPid === null ? null : inspected.inspection.startedAt,
      unitFileState,
      installedSha256,
      desiredSha256: entry.contentSha256,
      pausedByRun: input.pauseHolds.get(entry.unit) ?? null,
      timer,
    });
  }

  const stalePlists = await findStaleLaunchdDevStandPlists({
    launchdAgentsDir: driver.launchdAgentsDir,
    declarationId: declaration.id,
    canonicalRepoRoot,
    declaredPlistFilenames: new Set(
      desiredPlan.roles.map((entry) => entry.plistFilename),
    ),
    declaredRoleIds: new Set(declaration.roles.map((role) => role.id)),
  });

  return {
    id: declaration.id,
    repoRoot: canonicalRepoRoot,
    slice: declaration.slice,
    roles,
    staleUnits: stalePlists.map(({ unit, roleId, path: filePath }) => ({
      unit,
      roleId,
      path: filePath,
    })),
    memoryPauseStatus: input.pauseSnapshot.status,
  };
}

/**
 * The last `lines` lines of a role's whole log that fall in the window and contain `match`, kept as
 * they are found so memory holds only them. `--since` reads a line without a time as part of the
 * window when the last timed line before it was, and does not narrow a log that has no times at all,
 * as `filterLogEntries` does.
 */
async function searchLaunchdLog(
  logPath: string,
  lines: number,
  sinceMs: number | undefined,
  match: string | undefined,
): Promise<HostAppsLogEntry[]> {
  const timed: HostAppsLogEntry[] = [];
  const untimed: HostAppsLogEntry[] = [];
  const keep = (into: HostAppsLogEntry[], entry: HostAppsLogEntry) => {
    into.push(entry);
    if (into.length > lines * 2) into.splice(0, into.length - lines);
  };
  let sawTime = false;
  let lastKnownMs: number | null = null;
  await forEachLaunchdLogLine(logPath, (line) => {
    if (match !== undefined && !line.includes(match)) {
      const ts = extractLogLineTimestamp(line);
      const ms = ts === null ? Number.NaN : Date.parse(ts);
      if (Number.isFinite(ms)) {
        sawTime = true;
        lastKnownMs = ms;
      }
      return;
    }
    const entry = { ts: extractLogLineTimestamp(line), line };
    if (sinceMs === undefined) {
      keep(timed, entry);
      return;
    }
    keep(untimed, entry);
    const ms = entry.ts === null ? Number.NaN : Date.parse(entry.ts);
    if (Number.isFinite(ms)) {
      sawTime = true;
      lastKnownMs = ms;
      if (ms >= sinceMs) keep(timed, entry);
    } else if (lastKnownMs !== null && lastKnownMs >= sinceMs) {
      keep(timed, entry);
    }
  });
  return (sinceMs === undefined || sawTime ? timed : untimed).slice(-lines);
}

/** Read bounded per-role log tails or stream live logs via `driver.followLogFiles` on macOS. */
export async function logsLaunchdDevStand(input: {
  readonly declaration: DevStandDeclaration;
  readonly selectedRoles: readonly DevStandRole[];
  readonly driver: DevStandHostDriver;
  readonly lines: number;
  readonly follow: boolean;
  readonly sinceMs?: number;
  readonly match?: string;
  readonly json?: boolean;
}): Promise<LogsDevStandResult> {
  const units = input.selectedRoles.map((role) =>
    resolveDevStandRoleUnit(input.declaration.id, role),
  );
  const logPaths = input.selectedRoles.map((role) =>
    devStandLaunchdLogPath(input.driver.launchdLogRoot, input.declaration.id, role.id),
  );

  if (input.follow) {
    if (input.sinceMs !== undefined) {
      throw new DevStandRunnerRefusal(
        'dev-stand-args-invalid',
        '--since cannot be combined with --follow on macOS log files',
      );
    }
    let exitCode: number;
    try {
      exitCode = await input.driver.followLogFiles(logPaths, input.lines);
    } catch (error) {
      rethrowLaunchdRefusal(error);
    }
    return { followed: true, exitCode, units, output: '' };
  }

  const structured =
    Boolean(input.json) || input.sinceMs !== undefined || input.match !== undefined;
  const readFilteredRoleEntries = async (
    logPath: string,
  ): Promise<HostAppsLogEntry[]> => {
    if (input.sinceMs !== undefined) {
      const info = await statOrNull(logPath);
      if (info === null || info.mtimeMs < input.sinceMs) return [];
    }
    if (input.sinceMs !== undefined || input.match !== undefined) {
      try {
        return await searchLaunchdLog(logPath, input.lines, input.sinceMs, input.match);
      } catch (error) {
        rethrowLaunchdRefusal(error);
      }
    }
    let tail: string;
    try {
      tail = await readLaunchdLogTail(logPath, input.lines, 4 * 1_048_576);
    } catch (error) {
      rethrowLaunchdRefusal(error);
    }
    if (tail.length === 0) return [];
    const trimmed = tail.endsWith('\n') ? tail.slice(0, -1) : tail;
    return trimmed
      .split('\n')
      .map((line) => ({ ts: extractLogLineTimestamp(line), line }))
      .slice(-input.lines);
  };

  if (structured) {
    const collected: HostAppsLogEntry[] = [];
    for (const logPath of logPaths) {
      collected.push(...(await readFilteredRoleEntries(logPath)));
    }
    const selected = collected.slice(-input.lines);
    const cleanLines = selected.map((entry) => entry.line);
    return {
      followed: false,
      exitCode: 0,
      units,
      output: cleanLines.length > 0 ? `${cleanLines.join('\n')}\n` : '',
      lines: cleanLines,
      entries: selected,
    };
  }

  if (input.selectedRoles.length === 1) {
    const onlyPath = logPaths[0];
    if (onlyPath === undefined) {
      return { followed: false, exitCode: 0, units, output: '' };
    }
    let output: string;
    try {
      output = await readLaunchdLogTail(onlyPath, input.lines);
    } catch (error) {
      rethrowLaunchdRefusal(error);
    }
    return { followed: false, exitCode: 0, units, output };
  }

  const sections: string[] = [];
  for (let index = 0; index < input.selectedRoles.length; index += 1) {
    const role = input.selectedRoles[index];
    const logPath = logPaths[index];
    if (role === undefined || logPath === undefined) continue;
    let tail: string;
    try {
      tail = await readLaunchdLogTail(logPath, input.lines);
    } catch (error) {
      rethrowLaunchdRefusal(error);
    }
    const body = tail.trimEnd();
    if (body.length > 0) {
      sections.push(`==> ${role.id} <==\n${body}`);
    }
  }
  const output = sections.length > 0 ? `${sections.join('\n\n')}\n` : '';
  return { followed: false, exitCode: 0, units, output };
}
