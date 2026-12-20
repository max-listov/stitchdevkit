import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  ProcessStopOrderError,
  processStopWaves,
} from '../process/process-stop-order.ts';
import {
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
} from './contract.ts';
import {
  assertRootForSystemUnitDir,
  assertSupportedHost,
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
  type DevStandSystemdUnitSnapshot,
  isSystemdUnitActive,
  requireSystemctlZero,
  waveStopCommandTimeoutMs,
} from './host-driver.ts';
import { downLaunchdDevStand } from './launchd-down.ts';
import { readBoundedRegularFileNoFollow, verifyDevStandOwnership } from './ownership.ts';
import {
  filterDevStandForPlatform,
  selectDevStandRoleIdsForProfile,
} from './profile-selection.ts';
import { dependencyRoleIds } from './role-dependencies.ts';
import { devStandInstalledUnit, devStandRoleUnits } from './role-units.ts';

/** Result of `downDevStand`. */
export interface DownDevStandResult {
  id: string;
  stoppedWaves: string[][];
  alreadyStoppedUnits: string[];
  /** The units `--persist` disabled, so they stay down after a reboot; empty without it. */
  offAtBoot: string[];
}

function roleGraphNodes(declaration: DevStandDeclaration) {
  return declaration.roles.map((role) => ({
    name: role.id,
    dependsOn: dependencyRoleIds(role),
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

/**
 * Proves every unit of the selected roles (a scheduled role's timer as well as its service) is
 * the stand's own before anything controls it, and returns the ones not installed.
 */
export async function assertSelectedUnitsOwned(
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
    for (const unit of devStandRoleUnits(declaration.id, role)) {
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

/**
 * Stop selected roles (or the full DEV stand) in stop-wave order (dependents before providers),
 * querying live running units first so stopped dependents do not trigger false
 * `retained-dependent` refusals, and computing a dynamic wave timeout (`max(60s, maxStop + 30s)`).
 *
 * A scheduled role is up while its timer is armed: down stops the timer first, so it starts no
 * run, and then a run that is going.
 */
export async function downDevStand(input: {
  declaration: DevStandDeclaration;
  repoRoot: string;
  profile?: string;
  roles?: readonly string[];
  driver?: DevStandHostDriver;
  /**
   * Keep the roles down after a reboot/login too: disables their units/agents after stopping.
   * Without it, a stop lasts until the next boot/login; `up` re-enables auto-boot roles.
   */
  persist?: boolean;
}): Promise<DownDevStandResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertSupportedHost(driver, 'down');
  assertRootForSystemUnitDir(driver, 'down');

  const osDeclaration = filterDevStandForPlatform(input.declaration, driver.platform);
  const selectedIds = selectDevStandRoleIdsForProfile({
    osDeclaration,
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
    ...(input.roles !== undefined ? { roles: input.roles } : {}),
  });
  if (driver.platform === 'darwin') {
    return await downLaunchdDevStand({
      declaration: osDeclaration,
      repoRoot: input.repoRoot,
      selectedIds,
      driver,
      persist: Boolean(input.persist),
    });
  }
  const roleById = new Map(osDeclaration.roles.map((role) => [role.id, role]));
  const canonicalRepoRoot = await realpath(input.repoRoot);
  const unitsOf = (role: DevStandRole) => devStandRoleUnits(osDeclaration.id, role);
  const liveSnapshots = await driver.showUnits(osDeclaration.roles.flatMap(unitsOf));
  await assertSelectedUnitsOwned(
    osDeclaration,
    selectedIds,
    roleById,
    canonicalRepoRoot,
    driver,
    liveSnapshots,
  );

  const activeUnitsOf = (role: DevStandRole) =>
    unitsOf(role).filter((unit) => isSystemdUnitActive(liveSnapshots.get(unit)));
  const liveRunningRoleIds = new Set<string>();
  for (const role of osDeclaration.roles) {
    if (activeUnitsOf(role).length > 0) liveRunningRoleIds.add(role.id);
  }

  let stopWaves: string[][];
  try {
    stopWaves = processStopWaves(
      roleGraphNodes(osDeclaration),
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
      if (liveRunningRoleIds.has(role.id)) activeWaveRoles.push(role);
      else alreadyStoppedUnits.push(...unitsOf(role));
    }
    if (activeWaveRoles.length === 0) continue;
    const waveUnits = activeWaveRoles.flatMap(activeUnitsOf);
    const timeoutMs = waveStopCommandTimeoutMs(
      activeWaveRoles.map((role) => role.stopTimeoutMs),
    );
    requireSystemctlZero(
      await driver.runSystemctl(['stop', '--', ...waveUnits], { timeoutMs }),
      `systemctl stop ${waveUnits.join(' ')}`,
    );
    stoppedWaves.push(waveUnits);
  }

  const offAtBoot = input.persist
    ? selectedIds.flatMap((roleId) => {
        const role = roleById.get(roleId);
        return role === undefined
          ? []
          : [devStandInstalledUnit(input.declaration.id, role)];
      })
    : [];
  if (offAtBoot.length > 0) {
    requireSystemctlZero(
      await driver.runSystemctl(['disable', '--', ...offAtBoot]),
      `systemctl disable ${offAtBoot.join(' ')}`,
    );
  }
  return { id: input.declaration.id, stoppedWaves, alreadyStoppedUnits, offAtBoot };
}
