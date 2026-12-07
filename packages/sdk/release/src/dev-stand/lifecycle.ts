import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import {
  ProcessStopOrderError,
  processStopWaves,
} from '../process/process-stop-order.ts';
import {
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
  resolveDevStandRoleUnit,
} from './contract.ts';
import { verifyDevStandExecutable } from './executable.ts';
import {
  type EffectiveDevStandOptions,
  readDevStandHostDefaults,
  resolveEffectiveDevStandOptions,
} from './host-defaults.ts';
import type { DevStandHostDefaults } from './host-defaults-contract.ts';
import {
  assertLinuxHost,
  assertRootForSystemUnitDir,
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
  type DevStandSystemdUnitSnapshot,
  isSystemdUnitActive,
  requireSystemctlZero,
  resolveDevStandIdentity,
  selectDevStandRoleIds,
  waveStopCommandTimeoutMs,
} from './host-driver.ts';
import {
  activePauseHoldByUnit,
  computeDesiredDevStandPlan,
  type DevStandPauseHold,
} from './observe.ts';
import {
  readBoundedRegularFileNoFollow,
  verifyDevStandEnvFile,
  verifyDevStandOwnership,
} from './ownership.ts';
import { waitForDevStandRoleReadiness } from './readiness.ts';
import { type ApplyDevStandResult, applyDevStand } from './reconcile.ts';

/** Result of `upDevStand`. */
export interface UpDevStandResult {
  id: string;
  applied: ApplyDevStandResult | null;
  startedWaves: string[][];
  readyRoles: string[];
  warnings: string[];
}

/** Result of `downDevStand`. */
export interface DownDevStandResult {
  id: string;
  stoppedWaves: string[][];
  alreadyStoppedUnits: string[];
}

/** Result of `restartDevStand`. */
export interface RestartDevStandResult {
  id: string;
  down: DownDevStandResult;
  up: UpDevStandResult;
}

interface DevStandIdentityOptions {
  user?: string;
  group?: string;
  allowRoot?: boolean;
}

interface DevStandUpInput extends DevStandIdentityOptions {
  declaration: DevStandDeclaration;
  repoRoot: string;
  roles?: readonly string[];
  driver?: DevStandHostDriver;
  bunPath?: string;
  apply?: boolean;
  noApply?: boolean;
  force?: boolean;
  syncMemoryPolicy?: boolean;
  hostDefaults?: DevStandHostDefaults | null;
}

function identityOptionsOf(input: DevStandIdentityOptions): DevStandIdentityOptions {
  return {
    ...(input.user !== undefined ? { user: input.user } : {}),
    ...(input.group !== undefined ? { group: input.group } : {}),
    ...(input.allowRoot !== undefined ? { allowRoot: input.allowRoot } : {}),
  };
}

function roleGraphNodes(declaration: DevStandDeclaration) {
  return declaration.roles.map((role) => ({
    name: role.id,
    ...(role.dependsOn ? { dependsOn: role.dependsOn } : {}),
  }));
}

function isLoadedOrActiveHostUnit(
  snapshot: DevStandSystemdUnitSnapshot | undefined,
): boolean {
  if (snapshot === undefined) return false;
  return (
    isSystemdUnitActive(snapshot) ||
    snapshot.loadState !== 'not-found' ||
    snapshot.fragmentPath.length > 0
  );
}

async function assertSelectedUnitsOwned(
  declaration: DevStandDeclaration,
  selectedIds: readonly string[],
  roleById: ReadonlyMap<string, DevStandRole>,
  canonicalRepoRoot: string,
  driver: DevStandHostDriver,
  liveSnapshots?: ReadonlyMap<string, DevStandSystemdUnitSnapshot>,
): Promise<string[]> {
  const absentUnits: string[] = [];
  for (const roleId of selectedIds) {
    const role = roleById.get(roleId);
    if (role === undefined) continue;
    const unit = resolveDevStandRoleUnit(declaration.id, role);
    const unitPath = path.join(driver.systemdUnitDir, unit);
    const read = await readBoundedRegularFileNoFollow(unitPath);
    if (read.status === 'refused') {
      throw new DevStandRunnerRefusal('dev-stand-ownership-refused', read.detail);
    }
    if (read.status === 'present') {
      verifyDevStandOwnership({
        unitPath,
        declarationId: declaration.id,
        roleId,
        canonicalRepoRoot,
        bytes: read.bytes,
      });
    } else {
      absentUnits.push(unit);
    }
  }
  if (absentUnits.length > 0) {
    const snapshots = liveSnapshots ?? (await driver.showUnits(absentUnits));
    for (const unit of absentUnits) {
      const live = snapshots.get(unit);
      if (isLoadedOrActiveHostUnit(live)) {
        throw new DevStandRunnerRefusal(
          'dev-stand-ownership-refused',
          `${unit} is absent from ${driver.systemdUnitDir} but systemd reports it loaded/active (LoadState=${live?.loadState ?? 'unknown'}, ActiveState=${live?.activeState ?? 'unknown'}, FragmentPath=${live?.fragmentPath || 'none'}); refusing to control an unowned or vendor unit`,
        );
      }
    }
  }
  return absentUnits;
}

async function verifySelectedRolesBeforeStart(
  input: DevStandUpInput,
  effective: EffectiveDevStandOptions,
  canonicalRepoRoot: string,
  selectedRoles: readonly DevStandRole[],
  driver: DevStandHostDriver,
): Promise<void> {
  const identity = await resolveDevStandIdentity({
    canonicalRepoRoot,
    driver,
    ...(effective.user !== undefined ? { user: effective.user } : {}),
    ...(effective.group !== undefined ? { group: effective.group } : {}),
    allowRoot: effective.allowRoot,
  });
  for (const role of selectedRoles) {
    await verifyDevStandExecutable({
      declared: role.command.executable,
      canonicalRepoRoot,
      ...(effective.bunPath !== undefined ? { bunPath: effective.bunPath } : {}),
      which: driver.which,
      ...(driver.whichAll !== undefined ? { whichAll: driver.whichAll } : {}),
      ...(effective.preferredBinDirs !== undefined
        ? { preferredBinDirs: effective.preferredBinDirs }
        : {}),
      identity,
    });
  }
  const checkedEnvFiles = new Set<string>();
  const envCandidates = [
    ...(input.declaration.envFile !== undefined ? [input.declaration.envFile] : []),
    ...selectedRoles.flatMap((role) =>
      role.envFile !== undefined ? [role.envFile] : [],
    ),
  ];
  for (const relativeEnvFile of envCandidates) {
    if (checkedEnvFiles.has(relativeEnvFile)) continue;
    checkedEnvFiles.add(relativeEnvFile);
    await verifyDevStandEnvFile({ canonicalRepoRoot, relativeEnvFile, identity });
  }
}

async function reconcileBeforeUpIfNeeded(
  input: DevStandUpInput,
  effective: EffectiveDevStandOptions,
  hostDefaults: DevStandHostDefaults | null,
  canonicalRepoRoot: string,
  selectedIds: readonly string[],
  roleById: ReadonlyMap<string, DevStandRole>,
  driver: DevStandHostDriver,
): Promise<ApplyDevStandResult | null> {
  if (input.noApply) {
    const missingUnits = await assertSelectedUnitsOwned(
      input.declaration,
      selectedIds,
      roleById,
      canonicalRepoRoot,
      driver,
    );
    if (missingUnits.length > 0) {
      throw new DevStandRunnerRefusal(
        'dev-stand-command-failed',
        `unit(s) not installed in ${driver.systemdUnitDir}: ${missingUnits.join(', ')}; run \`devkit-dev apply\` or omit --no-apply`,
      );
    }
    return null;
  }

  const applyInput = {
    declaration: input.declaration,
    driver,
    repoRoot: canonicalRepoRoot,
    ...identityOptionsOf(input),
    ...(input.bunPath !== undefined ? { bunPath: input.bunPath } : {}),
    hostDefaults,
    ...(input.syncMemoryPolicy !== undefined
      ? { syncMemoryPolicy: input.syncMemoryPolicy }
      : {}),
  };
  if (input.apply) return await applyDevStand(applyInput);

  const desiredPlan = await computeDesiredDevStandPlan({
    declaration: input.declaration,
    canonicalRepoRoot,
    driver,
    ...(effective.user !== undefined ? { user: effective.user } : {}),
    ...(effective.group !== undefined ? { group: effective.group } : {}),
    allowRoot: effective.allowRoot,
    ...(effective.bunPath !== undefined ? { bunPath: effective.bunPath } : {}),
    ...(effective.preferredBinDirs !== undefined
      ? { preferredBinDirs: effective.preferredBinDirs }
      : {}),
  });
  const sliceRead = await readBoundedRegularFileNoFollow(
    path.join(driver.systemdUnitDir, desiredPlan.slice.unit),
  );
  let needsApply = sliceRead.status !== 'present';
  if (!needsApply) {
    for (const unitPlan of desiredPlan.units) {
      const read = await readBoundedRegularFileNoFollow(
        path.join(driver.systemdUnitDir, unitPlan.unit),
      );
      if (read.status !== 'present' || sha256Hex(read.bytes) !== unitPlan.contentSha256) {
        needsApply = true;
        break;
      }
    }
  }
  return needsApply ? await applyDevStand(applyInput) : null;
}

async function checkActivePauseHolds(
  targetUnits: readonly string[],
  driver: DevStandHostDriver,
  force: boolean | undefined,
): Promise<string[]> {
  const holds = activePauseHoldByUnit(await driver.readMemoryPauses());
  const pausedTargets: Array<{ unit: string; hold: DevStandPauseHold }> = [];
  for (const unit of targetUnits) {
    const hold = holds.get(unit);
    if (hold !== undefined) pausedTargets.push({ unit, hold });
  }
  if (pausedTargets.length === 0) return [];
  const first = pausedTargets[0];
  const unitsList = pausedTargets.map((entry) => entry.unit).join(', ');
  const ownerLabel = first?.hold.label ?? 'active heavy run';
  if (!force) {
    throw new DevStandRunnerRefusal(
      'dev-stand-paused-by-run',
      `unit(s) ${unitsList} are paused by ${ownerLabel} (pid=${first?.hold.pid}); wait for the run to restore them or pass --force`,
    );
  }
  return [
    `--force bypassed active memory pause by ${ownerLabel} (pid=${first?.hold.pid}) on ${unitsList}`,
  ];
}

/**
 * Start selected roles (or the full DEV stand) in dependency start-wave order (providers first),
 * auto-applying missing/drifted units unless `--no-apply` is set, guarding against active heavy
 * run pauses unless `--force` is passed, and waiting for loopback HTTP readiness with fail-fast
 * unit-crash detection.
 */
export async function upDevStand(input: DevStandUpInput): Promise<UpDevStandResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertLinuxHost(driver, 'up');
  assertRootForSystemUnitDir(driver, 'up');

  const selectedIds = selectDevStandRoleIds(input.declaration, input.roles);
  const selectedSet = new Set(selectedIds);
  const roleById = new Map(input.declaration.roles.map((role) => [role.id, role]));
  const selectedRoles = selectedIds
    .map((roleId) => roleById.get(roleId))
    .filter((role): role is DevStandRole => role !== undefined);
  const canonicalRepoRoot = await realpath(input.repoRoot);
  const hostDefaults =
    input.hostDefaults !== undefined
      ? input.hostDefaults
      : await readDevStandHostDefaults(driver.policyDir);
  const effective = resolveEffectiveDevStandOptions({
    cli: {
      ...identityOptionsOf(input),
      ...(input.bunPath !== undefined ? { bunPath: input.bunPath } : {}),
    },
    hostDefaults,
  });

  const applied = await reconcileBeforeUpIfNeeded(
    input,
    effective,
    hostDefaults,
    canonicalRepoRoot,
    selectedIds,
    roleById,
    driver,
  );
  if (applied === null) {
    await verifySelectedRolesBeforeStart(
      input,
      effective,
      canonicalRepoRoot,
      selectedRoles,
      driver,
    );
  }
  const warnings: string[] = applied ? [...applied.warnings] : [];
  const targetUnits = selectedRoles.map((role) =>
    resolveDevStandRoleUnit(input.declaration.id, role),
  );
  warnings.push(...(await checkActivePauseHolds(targetUnits, driver, input.force)));

  const allStopWaves = processStopWaves(
    roleGraphNodes(input.declaration),
    new Set(input.declaration.roles.map((role) => role.id)),
  );
  const startWaves = [...allStopWaves]
    .reverse()
    .map((wave) => wave.filter((roleId) => selectedSet.has(roleId)))
    .filter((wave) => wave.length > 0);

  const startedWaves: string[][] = [];
  const readyRoles: string[] = [];

  for (const wave of startWaves) {
    const waveRoles = wave
      .map((roleId) => roleById.get(roleId))
      .filter((role): role is DevStandRole => role !== undefined);
    const waveUnits = waveRoles.map((role) =>
      resolveDevStandRoleUnit(input.declaration.id, role),
    );
    requireSystemctlZero(
      await driver.runSystemctl(['start', '--', ...waveUnits]),
      `systemctl start ${waveUnits.join(' ')}`,
    );
    startedWaves.push(waveUnits);

    await Promise.all(
      waveRoles.map(async (role) => {
        const unit = resolveDevStandRoleUnit(input.declaration.id, role);
        await waitForDevStandRoleReadiness(role, unit, driver);
        readyRoles.push(role.id);
      }),
    );
  }

  return { id: input.declaration.id, applied, startedWaves, readyRoles, warnings };
}

/**
 * Stop selected roles (or the full DEV stand) in stop-wave order (dependents before providers),
 * querying live running units first so stopped dependents do not trigger false
 * `retained-dependent` refusals, and computing a dynamic wave timeout (`max(60s, maxStop + 30s)`).
 */
export async function downDevStand(input: {
  declaration: DevStandDeclaration;
  repoRoot: string;
  roles?: readonly string[];
  driver?: DevStandHostDriver;
}): Promise<DownDevStandResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertLinuxHost(driver, 'down');
  assertRootForSystemUnitDir(driver, 'down');

  const selectedIds = selectDevStandRoleIds(input.declaration, input.roles);
  const roleById = new Map(input.declaration.roles.map((role) => [role.id, role]));
  const canonicalRepoRoot = await realpath(input.repoRoot);
  const allUnits = input.declaration.roles.map((role) =>
    resolveDevStandRoleUnit(input.declaration.id, role),
  );
  const liveSnapshots = await driver.showUnits(allUnits);
  await assertSelectedUnitsOwned(
    input.declaration,
    selectedIds,
    roleById,
    canonicalRepoRoot,
    driver,
    liveSnapshots,
  );

  const liveRunningRoleIds = new Set<string>();
  for (const role of input.declaration.roles) {
    const unit = resolveDevStandRoleUnit(input.declaration.id, role);
    if (isSystemdUnitActive(liveSnapshots.get(unit))) liveRunningRoleIds.add(role.id);
  }

  let stopWaves: string[][];
  try {
    stopWaves = processStopWaves(
      roleGraphNodes(input.declaration),
      new Set(selectedIds),
      liveRunningRoleIds,
    );
  } catch (error) {
    if (error instanceof ProcessStopOrderError) {
      throw new DevStandRunnerRefusal(
        'dev-stand-dependency-refused',
        `cannot stop role(s) while active dependent remains running (${error.code}: ${error.processes.join(' -> ')})`,
        { cause: error },
      );
    }
    throw error;
  }

  const stoppedWaves: string[][] = [];
  const alreadyStoppedUnits: string[] = [];

  for (const wave of stopWaves) {
    const activeWaveRoles: DevStandRole[] = [];
    for (const roleId of wave) {
      const role = roleById.get(roleId);
      if (role === undefined) continue;
      const unit = resolveDevStandRoleUnit(input.declaration.id, role);
      if (liveRunningRoleIds.has(role.id)) activeWaveRoles.push(role);
      else alreadyStoppedUnits.push(unit);
    }
    if (activeWaveRoles.length === 0) continue;
    const waveUnits = activeWaveRoles.map((role) =>
      resolveDevStandRoleUnit(input.declaration.id, role),
    );
    const timeoutMs = waveStopCommandTimeoutMs(
      activeWaveRoles.map((role) => role.stopTimeoutMs),
    );
    requireSystemctlZero(
      await driver.runSystemctl(['stop', '--', ...waveUnits], { timeoutMs }),
      `systemctl stop ${waveUnits.join(' ')}`,
    );
    stoppedWaves.push(waveUnits);
  }

  return { id: input.declaration.id, stoppedWaves, alreadyStoppedUnits };
}

/** Stop selected roles in stop-wave order, then start them again in start-wave order. */
export async function restartDevStand(
  input: DevStandUpInput,
): Promise<RestartDevStandResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertLinuxHost(driver, 'restart');
  assertRootForSystemUnitDir(driver, 'restart');
  const canonicalRepoRoot = await realpath(input.repoRoot);
  const hostDefaults =
    input.hostDefaults !== undefined
      ? input.hostDefaults
      : await readDevStandHostDefaults(driver.policyDir);
  const effective = resolveEffectiveDevStandOptions({
    cli: {
      ...identityOptionsOf(input),
      ...(input.bunPath !== undefined ? { bunPath: input.bunPath } : {}),
    },
    hostDefaults,
  });
  const selectedIds = selectDevStandRoleIds(input.declaration, input.roles);
  const roleById = new Map(input.declaration.roles.map((role) => [role.id, role]));
  const selectedRoles = selectedIds
    .map((roleId) => roleById.get(roleId))
    .filter((role): role is DevStandRole => role !== undefined);
  await verifySelectedRolesBeforeStart(
    input,
    effective,
    canonicalRepoRoot,
    selectedRoles,
    driver,
  );
  const targetUnits = selectedRoles.map((role) =>
    resolveDevStandRoleUnit(input.declaration.id, role),
  );
  await checkActivePauseHolds(targetUnits, driver, input.force);

  const down = await downDevStand({
    declaration: input.declaration,
    repoRoot: input.repoRoot,
    ...(input.roles !== undefined ? { roles: input.roles } : {}),
    driver,
  });
  const up = await upDevStand({ ...input, driver, hostDefaults });
  return { id: input.declaration.id, down, up };
}
