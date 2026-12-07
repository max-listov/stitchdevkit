import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { commandText } from '../../../src/command.ts';
import type { NodeMemoryPauseSnapshot } from '../run/node-memory-pauses.ts';
import {
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
  resolveDevStandRoleUnit,
} from './contract.ts';
import {
  resolveAccessibleDevStandExecutable,
  resolveDevStandExecutablePath,
} from './executable.ts';
import {
  readDevStandHostDefaults,
  resolveEffectiveDevStandOptions,
} from './host-defaults.ts';
import type { DevStandHostDefaults } from './host-defaults-contract.ts';
import {
  assertLinuxHost,
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
  requireSystemctlZero,
  resolveDevStandIdentity,
  selectDevStandRoleIds,
} from './host-driver.ts';
import {
  findStaleDevStandUnits,
  readBoundedRegularFileNoFollow,
  type StaleDevStandUnit,
} from './ownership.ts';
import {
  parseDevStandOwnership,
  parseInstalledDevStandServiceIdentity,
  type RenderedDevStandPlan,
  renderDevStandPlan,
} from './render.ts';

/** Active heavy-run memory pause currently holding one or more units of a DEV stand. */
export interface DevStandPauseHold {
  pid: number;
  label: string | null;
  project: string | null;
  pausedAt: string;
  expectedReturnAt: string | null;
}

interface DevStandRoleStatus {
  roleId: string;
  unit: string;
  loadState: string;
  activeState: string;
  subState: string;
  mainPid: number | null;
  memoryCurrentBytes: number | null;
  unitFileState: 'in-sync' | 'drifted' | 'absent' | 'foreign' | 'unsafe';
  installedSha256: string | null;
  desiredSha256: string;
  pausedByRun: DevStandPauseHold | null;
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

interface LogsDevStandResult {
  followed: boolean;
  exitCode: number;
  units: string[];
  output: string;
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
  canonicalRepoRoot: string;
  driver: DevStandHostDriver;
  user?: string;
  group?: string;
  allowRoot?: boolean;
  allowRootOnReadOnly?: boolean;
  bunPath?: string;
  preferredBinDirs?: readonly string[];
}): Promise<RenderedDevStandPlan> {
  const identity = await resolveDevStandIdentity({
    canonicalRepoRoot: input.canonicalRepoRoot,
    driver: input.driver,
    ...(input.user !== undefined ? { user: input.user } : {}),
    ...(input.group !== undefined ? { group: input.group } : {}),
    ...(input.allowRoot !== undefined ? { allowRoot: input.allowRoot } : {}),
    ...(input.allowRootOnReadOnly ? { allowRootOnReadOnly: true } : {}),
  });
  const resolvedExecutables: Record<string, string> = {};
  for (const role of input.declaration.roles) {
    const baseInput = {
      declared: role.command.executable,
      canonicalRepoRoot: input.canonicalRepoRoot,
      ...(input.bunPath !== undefined ? { bunPath: input.bunPath } : {}),
      which: input.driver.which,
      ...(input.driver.whichAll !== undefined ? { whichAll: input.driver.whichAll } : {}),
      ...(input.preferredBinDirs !== undefined
        ? { preferredBinDirs: input.preferredBinDirs }
        : {}),
    };
    resolvedExecutables[role.id] =
      identity.uid >= 0
        ? await resolveAccessibleDevStandExecutable({
            ...baseInput,
            identity,
            strict: false,
          })
        : resolveDevStandExecutablePath(baseInput);
  }
  return renderDevStandPlan({
    declaration: input.declaration,
    repoRoot: input.canonicalRepoRoot,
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
    const parsed = parseInstalledDevStandServiceIdentity(read.bytes);
    if (parsed === null) return null;
    if (consensus === null) {
      consensus = parsed;
    } else if (consensus.user !== parsed.user || consensus.group !== parsed.group) {
      return null;
    }
  }
  return consensus;
}

/**
 * Inspect live systemd state (`ActiveState`, `SubState`, `MainPID`, `MemoryCurrent`), exact
 * full-file SHA-256 unit drift, stale units, and active heavy-run memory pauses.
 */
export async function statusDevStand(input: {
  declaration: DevStandDeclaration;
  repoRoot: string;
  roles?: readonly string[];
  driver?: DevStandHostDriver;
  user?: string;
  group?: string;
  allowRoot?: boolean;
  bunPath?: string;
  hostDefaults?: DevStandHostDefaults | null;
}): Promise<DevStandStatusResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertLinuxHost(driver, 'status');

  const selectedIds = selectDevStandRoleIds(input.declaration, input.roles);
  const selectedSet = new Set(selectedIds);
  const canonicalRepoRoot = await realpath(input.repoRoot);
  const hostDefaults =
    input.hostDefaults !== undefined
      ? input.hostDefaults
      : await readDevStandHostDefaults(driver.policyDir);
  const effective = resolveEffectiveDevStandOptions({
    cli: {
      ...(input.user !== undefined ? { user: input.user } : {}),
      ...(input.group !== undefined ? { group: input.group } : {}),
      ...(input.allowRoot !== undefined ? { allowRoot: input.allowRoot } : {}),
      ...(input.bunPath !== undefined ? { bunPath: input.bunPath } : {}),
    },
    hostDefaults,
  });

  const unitReads = new Map<
    string,
    Awaited<ReturnType<typeof readBoundedRegularFileNoFollow>>
  >();
  for (const role of input.declaration.roles) {
    const unit = resolveDevStandRoleUnit(input.declaration.id, role);
    unitReads.set(
      unit,
      await readBoundedRegularFileNoFollow(path.join(driver.systemdUnitDir, unit)),
    );
  }

  const inferredIdentity = effective.hasExplicitIdentity
    ? null
    : inferInstalledOwnedIdentity({
        declaration: input.declaration,
        canonicalRepoRoot,
        unitReads,
      });

  const desiredPlan = await computeDesiredDevStandPlan({
    declaration: input.declaration,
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
  const snapshots = await driver.showUnits(selectedUnitPlans.map((entry) => entry.unit));
  const pauseSnapshot = await driver.readMemoryPauses();
  const pauseHolds = activePauseHoldByUnit(pauseSnapshot);

  const roles: DevStandRoleStatus[] = [];
  for (const unitPlan of selectedUnitPlans) {
    const read =
      unitReads.get(unitPlan.unit) ??
      (await readBoundedRegularFileNoFollow(
        path.join(driver.systemdUnitDir, unitPlan.unit),
      ));
    let unitFileState: DevStandRoleStatus['unitFileState'];
    let installedSha256: string | null = null;

    if (read.status === 'absent') {
      unitFileState = 'absent';
    } else if (read.status === 'refused') {
      unitFileState = 'unsafe';
    } else {
      installedSha256 = sha256Hex(read.bytes);
      const ownership = parseDevStandOwnership(read.bytes);
      if (
        ownership === null ||
        ownership.id !== input.declaration.id ||
        ownership.role !== unitPlan.roleId ||
        ownership.root !== canonicalRepoRoot
      ) {
        unitFileState = 'foreign';
      } else if (installedSha256 === unitPlan.contentSha256) {
        unitFileState = 'in-sync';
      } else {
        unitFileState = 'drifted';
      }
    }

    const live = snapshots.get(unitPlan.unit);
    roles.push({
      roleId: unitPlan.roleId,
      unit: unitPlan.unit,
      loadState: live?.loadState ?? 'unknown',
      activeState: live?.activeState ?? 'unknown',
      subState: live?.subState ?? 'unknown',
      mainPid: live?.mainPid ?? null,
      memoryCurrentBytes: live?.memoryCurrentBytes ?? null,
      unitFileState,
      installedSha256,
      desiredSha256: unitPlan.contentSha256,
      pausedByRun: pauseHolds.get(unitPlan.unit) ?? null,
    });
  }

  const staleUnits = await findStaleDevStandUnits({
    systemdUnitDir: driver.systemdUnitDir,
    declarationId: input.declaration.id,
    canonicalRepoRoot,
    declaredUnits: new Set(desiredPlan.units.map((entry) => entry.unit)),
    declaredRoleIds: new Set(input.declaration.roles.map((role) => role.id)),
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

/** Read bounded journal logs (`runFiniteCommand`) or stream live logs (`runTerminalCommand`). */
export async function logsDevStand(input: {
  declaration: DevStandDeclaration;
  roles?: readonly string[];
  driver?: DevStandHostDriver;
  lines?: number;
  follow?: boolean;
}): Promise<LogsDevStandResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertLinuxHost(driver, 'logs');

  const lines = input.lines ?? 100;
  if (!Number.isSafeInteger(lines) || lines < 1 || lines > 10_000) {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      `--lines must be an integer between 1 and 10000: ${lines}`,
    );
  }

  const selectedIds = selectDevStandRoleIds(input.declaration, input.roles);
  const roleById = new Map(input.declaration.roles.map((role) => [role.id, role]));
  const units = selectedIds
    .map((roleId) => roleById.get(roleId))
    .filter((role): role is DevStandRole => role !== undefined)
    .map((role) => resolveDevStandRoleUnit(input.declaration.id, role));
  const unitArgs = units.flatMap((unit) => ['-u', unit]);

  if (input.follow) {
    const exitCode = await driver.runJournalctlFollow([
      '-n',
      String(lines),
      '-f',
      ...unitArgs,
    ]);
    return { followed: true, exitCode, units, output: '' };
  }

  const outcome = await driver.runJournalctlCapture(['-n', String(lines), ...unitArgs]);
  requireSystemctlZero(outcome, `journalctl ${unitArgs.join(' ')}`);
  return {
    followed: false,
    exitCode: 0,
    units,
    output: commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
  };
}
