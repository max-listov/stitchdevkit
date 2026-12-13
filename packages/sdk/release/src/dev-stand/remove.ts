import { realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { NODE_DEV_STANDS_POLICY_FILE } from '../node/dev-stands/contract.ts';
import { withdrawRemovedDevStands } from '../node/dev-stands/policy-withdraw.ts';
import { processStopWaves } from '../process/process-stop-order.ts';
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
  isSystemdUnitActive,
  requireSystemctlZero,
  waveStopCommandTimeoutMs,
} from './host-driver.ts';
import { removeLaunchdDevStand } from './launchd-reconcile.ts';
import { readBoundedRegularFileNoFollow, verifyDevStandOwnership } from './ownership.ts';
import {
  type ReleaseMemorySyncResult,
  syncReleaseMemoryForDevStand,
} from './policy-sync.ts';
import { dependencyRoleIds } from './role-dependencies.ts';
import { devStandInstalledUnit, devStandRoleUnits } from './role-units.ts';

/** Result of `removeDevStand`. */
export interface RemoveDevStandResult {
  id: string;
  repoRoot: string;
  stoppedWaves: string[][];
  removedUnits: string[];
  alreadyAbsentUnits: string[];
  memoryPolicy: ReleaseMemorySyncResult;
  /** The stands taken out of the node's `dev-stands.json` with their units. */
  withdrawnDeclarations: string[];
  warnings: string[];
}

/**
 * Preflight ownership across ALL roles before removing anything, stop units in stop-wave order,
 * disable BEFORE unlinking, reload systemd, best-effort `reset-failed`, and remove the stand from
 * `release-memory.json`. Never deletes `<slice>`.
 *
 * A scheduled role's timer goes with its service: it is stopped first, so it starts no run while
 * the service is stopped, and it is the unit disabled, because the service has no install section.
 */
export async function removeDevStand(input: {
  declaration: DevStandDeclaration;
  repoRoot: string;
  driver?: DevStandHostDriver;
  syncMemoryPolicy?: boolean;
}): Promise<RemoveDevStandResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertSupportedHost(driver, 'remove');
  assertRootForSystemUnitDir(driver, 'remove');
  if (driver.platform === 'darwin') {
    return await removeLaunchdDevStand({ ...input, driver });
  }

  const canonicalRepoRoot = await realpath(input.repoRoot);
  const roleById = new Map(input.declaration.roles.map((role) => [role.id, role]));
  const unitsOf = (role: DevStandRole) => devStandRoleUnits(input.declaration.id, role);
  const presentUnits: string[] = [];
  const alreadyAbsentUnits: string[] = [];

  for (const role of input.declaration.roles) {
    for (const unit of unitsOf(role)) {
      const unitPath = path.join(driver.systemdUnitDir, unit);
      const read = await readBoundedRegularFileNoFollow(unitPath);
      if (read.status === 'refused') {
        throw new DevStandRunnerRefusal('dev-stand-ownership-refused', read.detail);
      }
      if (read.status === 'present') {
        verifyDevStandOwnership({
          unitPath,
          declarationId: input.declaration.id,
          roleId: role.id,
          canonicalRepoRoot,
          bytes: read.bytes,
        });
        presentUnits.push(unit);
      } else {
        alreadyAbsentUnits.push(unit);
      }
    }
  }

  const allUnits = input.declaration.roles.flatMap(unitsOf);
  const liveSnapshots = await driver.showUnits(allUnits);
  const stopWaves = processStopWaves(
    input.declaration.roles.map((role) => ({
      name: role.id,
      dependsOn: dependencyRoleIds(role),
    })),
    new Set(input.declaration.roles.map((role) => role.id)),
  );

  const stoppedWaves: string[][] = [];
  for (const wave of stopWaves) {
    const waveRoles = wave
      .map((roleId) => roleById.get(roleId))
      .filter((role): role is NonNullable<typeof role> => role !== undefined);
    const activeWaveUnits = waveRoles
      .flatMap(unitsOf)
      .filter((unit) => isSystemdUnitActive(liveSnapshots.get(unit)));
    if (activeWaveUnits.length === 0) continue;
    const timeoutMs = waveStopCommandTimeoutMs(
      waveRoles.map((role) => role.stopTimeoutMs),
    );
    requireSystemctlZero(
      await driver.runSystemctl(['stop', '--', ...activeWaveUnits], { timeoutMs }),
      `systemctl stop ${activeWaveUnits.join(' ')}`,
    );
    stoppedWaves.push(activeWaveUnits);
  }

  const present = new Set(presentUnits);
  const installed = input.declaration.roles
    .map((role) => devStandInstalledUnit(input.declaration.id, role))
    .filter((unit) => present.has(unit));
  if (installed.length > 0) {
    requireSystemctlZero(
      await driver.runSystemctl(['disable', '--', ...installed]),
      `systemctl disable ${installed.join(' ')}`,
    );
  }
  for (const unit of presentUnits) {
    await orNullWhenAbsent(() => unlink(path.join(driver.systemdUnitDir, unit)));
  }

  requireSystemctlZero(
    await driver.runSystemctl(['daemon-reload']),
    'systemctl daemon-reload',
  );
  // tolerates: reset-failed exits non-zero when units are already unloaded or not in failed state.
  await driver.runSystemctl(['reset-failed', '--', ...allUnits]).catch(() => undefined);

  const memoryPolicy = await syncReleaseMemoryForDevStand({
    action: 'remove',
    declaration: input.declaration,
    policyDir: driver.policyDir,
    stateRoot: driver.stateRoot,
    explicitSync: Boolean(input.syncMemoryPolicy),
    platform: driver.platform,
    ...(driver.releaseMemoryJudges !== undefined
      ? { liveJudge: driver.releaseMemoryJudges }
      : {}),
    ...(driver.now !== undefined ? { now: driver.now } : {}),
  });

  const warnings = [...memoryPolicy.warnings];
  let withdrawnDeclarations: string[] = [];
  try {
    const withdrawal = await withdrawRemovedDevStands({
      policyDir: driver.policyDir,
      stateRoot: driver.stateRoot,
      systemdUnitDir: driver.systemdUnitDir,
      removedUnits: new Set(allUnits),
      removedStandIds: new Set([input.declaration.id]),
      ...(driver.now !== undefined ? { now: driver.now } : {}),
    });
    withdrawnDeclarations = [...withdrawal.withdrawn];
  } catch (error) {
    warnings.push(
      `units removed, but ${NODE_DEV_STANDS_POLICY_FILE} still declares ${input.declaration.id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return {
    id: input.declaration.id,
    repoRoot: canonicalRepoRoot,
    stoppedWaves,
    removedUnits: presentUnits,
    alreadyAbsentUnits,
    memoryPolicy,
    withdrawnDeclarations,
    warnings,
  };
}
