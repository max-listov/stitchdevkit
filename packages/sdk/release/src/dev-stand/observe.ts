import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { commandText } from '../../../src/command.ts';
import { overranCommandBound } from '../../../src/command-error.ts';
import {
  formatJournalctlSinceUtc,
  type HostAppsLogEntry,
  journalctlNewestMatchesArgs,
  parseJournalJsonOutput,
  parseLogSinceInstant,
} from '../host-apps/log-query.ts';
import type { NodeMemoryPauseSnapshot } from '../run/node-memory-pauses.ts';
import { parseSystemdServiceIdentity } from '../supervisor/systemd-service-identity.ts';
import {
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
  resolveDevStandRoleUnit,
} from './contract.ts';
import type { DevStandHostDefaults } from './host-defaults-contract.ts';
import {
  assertSupportedHost,
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
  journalSearchFoundNothing,
  requireSystemctlZero,
  resolveDevStandIdentity,
} from './host-driver.ts';
import { logsLaunchdDevStand, statusLaunchdDevStand } from './launchd-observe.ts';
import {
  findStaleDevStandUnits,
  readBoundedRegularFileNoFollow,
  type StaleDevStandUnit,
} from './ownership.ts';
import { parseDevStandOwnership } from './ownership-section.ts';
import {
  filterDevStandForPlatform,
  selectDevStandRoleIdsForProfile,
} from './profile-selection.ts';
import { type RenderedDevStandPlan, renderDevStandPlan } from './render.ts';
import { devStandRoleUnits } from './role-units.ts';
import { runsEarlierUnitDefinition } from './running-definition.ts';
import {
  readDevStandHostOptions,
  resolveDevStandRoleExecutables,
} from './stand-options.ts';

/** Active heavy-run memory pause currently holding one or more units of a DEV stand. */
export interface DevStandPauseHold {
  pid: number;
  label: string | null;
  project: string | null;
  pausedAt: string;
  expectedReturnAt: string | null;
}

type DevStandUnitFileState = 'in-sync' | 'drifted' | 'absent' | 'foreign' | 'unsafe';

/** A scheduled role's timer: the unit that is up while the stand is, its service runs between. */
interface DevStandTimerStatus {
  unit: string;
  loadState: string;
  activeState: string;
  subState: string;
  unitFileState: DevStandUnitFileState;
  installedSha256: string | null;
  desiredSha256: string;
}

interface DevStandRoleStatus {
  roleId: string;
  unit: string;
  loadState: string;
  activeState: string;
  subState: string;
  mainPid: number | null;
  memoryCurrentBytes: number | null;
  /**
   * Restarts the supervisor made since the role was last started by hand: systemd's `NRestarts`,
   * launchd's `runs` less the first. `null` when the supervisor does not say.
   */
  restarts: number | null;
  /** When the running process started, ISO-8601; `null` when the role runs no process. */
  startedAt: string | null;
  unitFileState: DevStandUnitFileState;
  installedSha256: string | null;
  desiredSha256: string;
  /**
   * The unit file changed after the role was started, so what runs is the definition before it; on
   * macOS also when the signed launcher was replaced under the role. Starting it again mends both.
   */
  runsEarlierDefinition: boolean;
  pausedByRun: DevStandPauseHold | null;
  /** Present for a scheduled role: its timer, read as the service is. */
  timer: DevStandTimerStatus | null;
}

/** Result of `statusDevStand`. */
export interface DevStandStatusResult {
  id: string;
  repoRoot: string;
  slice: string;
  roles: DevStandRoleStatus[];
  staleUnits: StaleDevStandUnit[];
  memoryPauseStatus: NodeMemoryPauseSnapshot['status'];
}

/** Result of `logsDevStand`. */
export interface LogsDevStandResult {
  followed: boolean;
  exitCode: number;
  units: string[];
  output: string;
  lines?: string[];
  entries?: HostAppsLogEntry[];
}

/** Map active heavy-run memory pause holds by unit name. */
export function activePauseHoldByUnit(
  snapshot: NodeMemoryPauseSnapshot,
): Map<string, DevStandPauseHold> {
  const holds = new Map<string, DevStandPauseHold>();
  if (snapshot.status !== 'ok') return holds;
  for (const entry of snapshot.pauses) {
    if (entry.state !== 'active') continue;
    const hold: DevStandPauseHold = {
      pid: entry.pid,
      label: entry.label,
      project: entry.project,
      pausedAt: entry.pausedAt,
      expectedReturnAt: entry.expectedReturnAt,
    };
    for (const stand of entry.stands) {
      if (!holds.has(stand)) holds.set(stand, hold);
    }
  }
  return holds;
}

/** Render the desired plan for drift comparison without running `apply` side effects. */
export async function computeDesiredDevStandPlan(input: {
  declaration: DevStandDeclaration;
  selectedRoleIds?: readonly string[];
  canonicalRepoRoot: string;
  driver: DevStandHostDriver;
  user?: string;
  group?: string;
  allowRoot?: boolean;
  allowRootOnReadOnly?: boolean;
  bunPath?: string;
  preferredBinDirs?: readonly string[];
}): Promise<RenderedDevStandPlan> {
  const selectedSet =
    input.selectedRoleIds !== undefined ? new Set(input.selectedRoleIds) : null;
  const rolesToResolve =
    selectedSet === null
      ? input.declaration.roles
      : input.declaration.roles.filter((role) => selectedSet.has(role.id));
  const identity = await resolveDevStandIdentity({
    canonicalRepoRoot: input.canonicalRepoRoot,
    driver: input.driver,
    ...(input.user !== undefined ? { user: input.user } : {}),
    ...(input.group !== undefined ? { group: input.group } : {}),
    ...(input.allowRoot !== undefined ? { allowRoot: input.allowRoot } : {}),
    ...(input.allowRootOnReadOnly ? { allowRootOnReadOnly: true } : {}),
  });
  const resolvedExecutables = await resolveDevStandRoleExecutables({
    roles: rolesToResolve,
    canonicalRepoRoot: input.canonicalRepoRoot,
    lookup: {
      ...(input.bunPath !== undefined ? { bunPath: input.bunPath } : {}),
      ...(input.preferredBinDirs !== undefined
        ? { preferredBinDirs: input.preferredBinDirs }
        : {}),
    },
    driver: input.driver,
    identity,
    mode: 'observe',
  });
  return renderDevStandPlan({
    declaration: input.declaration,
    ...(input.selectedRoleIds !== undefined
      ? { selectedRoleIds: input.selectedRoleIds }
      : {}),
    repoRoot: input.canonicalRepoRoot,
    namesPlace: input.driver.stateRoot,
    user: identity.user,
    group: identity.group,
    resolvedExecutables,
  });
}

function inferInstalledOwnedIdentity(input: {
  declaration: DevStandDeclaration;
  canonicalRepoRoot: string;
  unitReads: ReadonlyMap<
    string,
    Awaited<ReturnType<typeof readBoundedRegularFileNoFollow>>
  >;
}): { user: string; group: string } | null {
  let consensus: { user: string; group: string } | null = null;
  for (const role of input.declaration.roles) {
    const unit = resolveDevStandRoleUnit(input.declaration.id, role);
    const read = input.unitReads.get(unit);
    if (read?.status !== 'present') continue;
    const ownership = parseDevStandOwnership(read.bytes);
    if (
      ownership === null ||
      ownership.id !== input.declaration.id ||
      ownership.role !== role.id ||
      ownership.root !== input.canonicalRepoRoot
    ) {
      continue;
    }
    const parsed = parseSystemdServiceIdentity(read.bytes);
    if (parsed === null) return null;
    if (consensus === null) {
      consensus = parsed;
    } else if (consensus.user !== parsed.user || consensus.group !== parsed.group) {
      return null;
    }
  }
  return consensus;
}

/** How an installed unit file stands against the one the plan renders for its role. */
function unitFileStateOf(input: {
  read: Awaited<ReturnType<typeof readBoundedRegularFileNoFollow>>;
  standId: string;
  roleId: string;
  canonicalRepoRoot: string;
  desiredSha256: string;
}): { unitFileState: DevStandUnitFileState; installedSha256: string | null } {
  if (input.read.status === 'absent')
    return { unitFileState: 'absent', installedSha256: null };
  if (input.read.status === 'refused')
    return { unitFileState: 'unsafe', installedSha256: null };
  const installedSha256 = sha256Hex(input.read.bytes);
  const ownership = parseDevStandOwnership(input.read.bytes);
  if (
    ownership === null ||
    ownership.id !== input.standId ||
    ownership.role !== input.roleId ||
    ownership.root !== input.canonicalRepoRoot
  )
    return { unitFileState: 'foreign', installedSha256 };
  return {
    unitFileState: installedSha256 === input.desiredSha256 ? 'in-sync' : 'drifted',
    installedSha256,
  };
}

/**
 * Inspect live systemd state (`ActiveState`, `SubState`, `MainPID`, `MemoryCurrent`), exact
 * full-file SHA-256 unit drift, stale units, and active heavy-run memory pauses. A scheduled
 * role is read twice: its timer, which is what is up while the stand is, and its service.
 */
export async function statusDevStand(input: {
  declaration: DevStandDeclaration;
  repoRoot: string;
  profile?: string;
  roles?: readonly string[];
  driver?: DevStandHostDriver;
  user?: string;
  group?: string;
  allowRoot?: boolean;
  bunPath?: string;
  hostDefaults?: DevStandHostDefaults | null;
}): Promise<DevStandStatusResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertSupportedHost(driver, 'status');

  const osDeclaration = filterDevStandForPlatform(input.declaration, driver.platform);
  const selectedIds = selectDevStandRoleIdsForProfile({
    osDeclaration,
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
    ...(input.roles !== undefined ? { roles: input.roles } : {}),
  });
  if (driver.platform === 'darwin') {
    const pauseSnapshot = await driver.readMemoryPauses();
    const pauseHolds = activePauseHoldByUnit(pauseSnapshot);
    return await statusLaunchdDevStand({
      ...input,
      declaration: osDeclaration,
      selectedIds,
      driver,
      pauseSnapshot,
      pauseHolds,
    });
  }
  const selectedSet = new Set(selectedIds);
  const { canonicalRepoRoot, effective } = await readDevStandHostOptions(input, driver);

  const unitReads = new Map<
    string,
    Awaited<ReturnType<typeof readBoundedRegularFileNoFollow>>
  >();
  for (const role of osDeclaration.roles) {
    const unit = resolveDevStandRoleUnit(osDeclaration.id, role);
    unitReads.set(
      unit,
      await readBoundedRegularFileNoFollow(path.join(driver.systemdUnitDir, unit)),
    );
  }

  const inferredIdentity = effective.hasExplicitIdentity
    ? null
    : inferInstalledOwnedIdentity({
        declaration: osDeclaration,
        canonicalRepoRoot,
        unitReads,
      });

  const desiredPlan = await computeDesiredDevStandPlan({
    declaration: osDeclaration,
    selectedRoleIds: selectedIds,
    canonicalRepoRoot,
    driver,
    ...(inferredIdentity !== null
      ? { user: inferredIdentity.user, group: inferredIdentity.group }
      : {
          ...(effective.user !== undefined ? { user: effective.user } : {}),
          ...(effective.group !== undefined ? { group: effective.group } : {}),
          allowRoot: effective.allowRoot,
          allowRootOnReadOnly: true,
        }),
    ...(effective.bunPath !== undefined ? { bunPath: effective.bunPath } : {}),
    ...(effective.preferredBinDirs !== undefined
      ? { preferredBinDirs: effective.preferredBinDirs }
      : {}),
  });

  const selectedUnitPlans = desiredPlan.units.filter((entry) =>
    selectedSet.has(entry.roleId),
  );
  const snapshots = await driver.showUnits(
    selectedUnitPlans.flatMap((entry) =>
      entry.timer === null ? [entry.unit] : [entry.unit, entry.timer.unit],
    ),
  );
  const pauseSnapshot = await driver.readMemoryPauses();
  const pauseHolds = activePauseHoldByUnit(pauseSnapshot);

  const roles: DevStandRoleStatus[] = [];
  for (const unitPlan of selectedUnitPlans) {
    const read =
      unitReads.get(unitPlan.unit) ??
      (await readBoundedRegularFileNoFollow(
        path.join(driver.systemdUnitDir, unitPlan.unit),
      ));
    const owner = {
      standId: input.declaration.id,
      roleId: unitPlan.roleId,
      canonicalRepoRoot,
    };
    const { unitFileState, installedSha256 } = unitFileStateOf({
      read,
      ...owner,
      desiredSha256: unitPlan.contentSha256,
    });
    const timerPlan = unitPlan.timer;
    const timerLive = timerPlan === null ? undefined : snapshots.get(timerPlan.unit);
    const timer: DevStandTimerStatus | null =
      timerPlan === null
        ? null
        : {
            unit: timerPlan.unit,
            loadState: timerLive?.loadState ?? 'unknown',
            activeState: timerLive?.activeState ?? 'unknown',
            subState: timerLive?.subState ?? 'unknown',
            ...unitFileStateOf({
              read: await readBoundedRegularFileNoFollow(
                path.join(driver.systemdUnitDir, timerPlan.unit),
              ),
              ...owner,
              desiredSha256: timerPlan.contentSha256,
            }),
            desiredSha256: timerPlan.contentSha256,
          };

    const live = snapshots.get(unitPlan.unit);
    roles.push({
      roleId: unitPlan.roleId,
      unit: unitPlan.unit,
      loadState: live?.loadState ?? 'unknown',
      activeState: live?.activeState ?? 'unknown',
      subState: live?.subState ?? 'unknown',
      mainPid: live?.mainPid ?? null,
      memoryCurrentBytes: live?.memoryCurrentBytes ?? null,
      restarts: live?.restarts ?? null,
      startedAt: live?.startedAt ?? null,
      unitFileState,
      installedSha256,
      desiredSha256: unitPlan.contentSha256,
      runsEarlierDefinition: await runsEarlierUnitDefinition(
        path.join(driver.systemdUnitDir, unitPlan.unit),
        live,
      ),
      pausedByRun: pauseHolds.get(unitPlan.unit) ?? null,
      timer,
    });
  }

  const staleUnits = await findStaleDevStandUnits({
    systemdUnitDir: driver.systemdUnitDir,
    declarationId: osDeclaration.id,
    canonicalRepoRoot,
    declaredUnits: new Set(
      osDeclaration.roles.flatMap((role) => devStandRoleUnits(osDeclaration.id, role)),
    ),
    declaredRoleIds: new Set(osDeclaration.roles.map((role) => role.id)),
  });

  return {
    id: input.declaration.id,
    repoRoot: canonicalRepoRoot,
    slice: input.declaration.slice,
    roles,
    staleUnits,
    memoryPauseStatus: pauseSnapshot.status,
  };
}

/**
 * Run a structured journal read, and refuse by name when its answer outgrows the output budget: the
 * runner's own `host-command-output-budget-exceeded` named neither the units nor what to ask instead.
 */
async function captureJournalWithinBudget(
  driver: DevStandHostDriver,
  units: readonly string[],
  args: readonly string[],
): ReturnType<DevStandHostDriver['runJournalctlCapture']> {
  try {
    return await driver.runJournalctlCapture(args);
  } catch (error) {
    if (!overranCommandBound(error, 'output-budget')) throw error;
    throw new DevStandRunnerRefusal(
      'dev-stand-logs-output-budget-exceeded',
      `the journal of ${units.join(', ')} for this read is larger than the 8 MiB a read may return; ask fewer lines (-n), a shorter --since, or --match`,
      { cause: error },
    );
  }
}

/** Read bounded journal logs (`runFiniteCommand`) or stream live logs (`runTerminalCommand`). */
export async function logsDevStand(input: {
  declaration: DevStandDeclaration;
  profile?: string;
  roles?: readonly string[];
  driver?: DevStandHostDriver;
  lines?: number;
  follow?: boolean;
  since?: string;
  match?: string;
  json?: boolean;
}): Promise<LogsDevStandResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertSupportedHost(driver, 'logs');

  const lines = input.lines ?? 100;
  if (!Number.isSafeInteger(lines) || lines < 1 || lines > 10_000) {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      `--lines must be an integer between 1 and 10000: ${lines}`,
    );
  }
  const sinceInstant =
    input.since !== undefined ? parseLogSinceInstant(input.since) : null;
  if (input.since !== undefined && sinceInstant === null) {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      `--since must be an ISO-8601 timestamp with timezone or compact duration (e.g. 15m, 1h): ${input.since}`,
    );
  }
  const match =
    input.match !== undefined && input.match.length > 0 ? input.match : undefined;
  if (input.follow && (input.json || match !== undefined)) {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      '--follow cannot be combined with --json or --match',
    );
  }

  const osDeclaration = filterDevStandForPlatform(input.declaration, driver.platform);
  const selectedIds = selectDevStandRoleIdsForProfile({
    osDeclaration,
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
    ...(input.roles !== undefined ? { roles: input.roles } : {}),
  });
  const roleById = new Map(osDeclaration.roles.map((role) => [role.id, role]));
  const selectedRoles = selectedIds
    .map((roleId) => roleById.get(roleId))
    .filter((role): role is DevStandRole => role !== undefined);
  if (driver.platform === 'darwin') {
    return await logsLaunchdDevStand({
      declaration: osDeclaration,
      selectedRoles,
      driver,
      lines,
      follow: Boolean(input.follow),
      ...(sinceInstant !== null ? { sinceMs: sinceInstant.getTime() } : {}),
      ...(match !== undefined ? { match } : {}),
      ...(input.json ? { json: true } : {}),
    });
  }
  const units = selectedRoles.map((role) =>
    resolveDevStandRoleUnit(osDeclaration.id, role),
  );
  const unitArgs = units.flatMap((unit) => ['-u', unit]);

  if (input.follow) {
    const exitCode = await driver.runJournalctlFollow([
      '-n',
      String(lines),
      '-f',
      ...(sinceInstant !== null
        ? ['--since', formatJournalctlSinceUtc(sinceInstant)]
        : []),
      ...unitArgs,
    ]);
    return { followed: true, exitCode, units, output: '' };
  }

  const structured = Boolean(input.json) || sinceInstant !== null || match !== undefined;
  if (!structured) {
    const outcome = await driver.runJournalctlCapture(['-n', String(lines), ...unitArgs]);
    requireSystemctlZero(outcome, `journalctl ${unitArgs.join(' ')}`);
    return {
      followed: false,
      exitCode: 0,
      units,
      output: commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
    };
  }

  const outcome = await captureJournalWithinBudget(driver, units, [
    '--no-pager',
    '--output=json',
    '--output-fields=MESSAGE',
    ...(sinceInstant !== null ? ['--since', formatJournalctlSinceUtc(sinceInstant)] : []),
    ...(match !== undefined ? journalctlNewestMatchesArgs(match) : []),
    '-n',
    String(lines),
    ...unitArgs,
  ]);
  if (match === undefined || !journalSearchFoundNothing(outcome))
    requireSystemctlZero(outcome, `journalctl ${unitArgs.join(' ')}`);
  const parsed = parseJournalJsonOutput(
    commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
  );
  const ordered = match !== undefined ? parsed.entries.toReversed() : parsed.entries;
  const filtered =
    match !== undefined ? ordered.filter((entry) => entry.line.includes(match)) : ordered;
  const selected = filtered.slice(-lines);
  const cleanLines = selected.map((entry) => entry.line);
  const entries: HostAppsLogEntry[] = selected.map(({ ts, line }) => ({ ts, line }));
  return {
    followed: false,
    exitCode: 0,
    units,
    output: cleanLines.length > 0 ? `${cleanLines.join('\n')}\n` : '',
    lines: cleanLines,
    entries,
  };
}
