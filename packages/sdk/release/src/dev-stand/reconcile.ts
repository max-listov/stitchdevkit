import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { processStopWaves } from '../process/process-stop-order.ts';
import { removeEarlierServiceEnvironmentFiles } from '../supervisor/service-environment-files.ts';
import { refuseHostUnitHidingItsPaths } from '../supervisor/unit-hidden-paths.ts';
import { type DevStandDeclaration, DevStandRunnerRefusal } from './contract.ts';
import type { DevStandHostDefaults } from './host-defaults-contract.ts';
import {
  assertRootForSystemUnitDir,
  assertSupportedHost,
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
  requireSystemctlZero,
} from './host-driver.ts';
import { writeLaunchFiles } from './launch-files.ts';
import { renderDevStandLaunchdPlan, toExplainRenderedPlan } from './launchd-plan.ts';
import { applyLaunchdDevStand } from './launchd-reconcile.ts';
import {
  findStaleDevStandUnits,
  readBoundedRegularFileNoFollow,
  type StaleDevStandUnit,
  verifyDevStandOwnership,
  verifyNoHostUnitShadowing,
} from './ownership.ts';
import {
  checkOutsideQueueForDevStand,
  type OutsideQueueCheckResult,
  type ReleaseMemorySyncResult,
  syncReleaseMemoryForDevStand,
} from './policy-sync.ts';
import {
  filterDevStandForPlatform,
  selectDevStandRoleIdsForProfile,
} from './profile-selection.ts';
import {
  devStandNamePlace,
  devStandUnitFiles,
  type RenderedDevStandPlan,
  renderDevStandPlan,
} from './render.ts';
import { dependencyRoleIds } from './role-dependencies.ts';
import { devStandRoleUnits } from './role-units.ts';
import {
  readDevStandHostOptions,
  resolveDevStandHostIdentity,
  resolveDevStandRoleExecutables,
  verifyDevStandEnvFiles,
} from './stand-options.ts';

/** Output of `explainDevStand` (pure cross-platform plan + wave order). */
export interface ExplainDevStandResult {
  plan: RenderedDevStandPlan;
  startWaves: string[][];
  stopWaves: string[][];
}

interface AppliedDevStandUnit {
  roleId: string;
  unit: string;
  path: string;
  action: 'created' | 'updated' | 'unchanged';
  contentSha256: string;
}

/** Result of `applyDevStand`. */
export interface ApplyDevStandResult {
  id: string;
  repoRoot: string;
  slice: {
    unit: string;
    path: string;
    action: 'created' | 'preserved';
  };
  units: AppliedDevStandUnit[];
  staleUnits: StaleDevStandUnit[];
  memoryPolicy: ReleaseMemorySyncResult;
  outsideQueue: OutsideQueueCheckResult;
  warnings: string[];
}

/**
 * Preview the exact rendered systemd slice, `.service` units, and start/stop waves for a DEV
 * stand. Safe on macOS and Linux (makes zero `getent`/`systemctl` calls on non-Linux hosts).
 */
export async function explainDevStand(input: {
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
}): Promise<ExplainDevStandResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  const osDeclaration = filterDevStandForPlatform(input.declaration, driver.platform);
  const selectedIds = selectDevStandRoleIdsForProfile({
    osDeclaration,
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
    ...(input.roles !== undefined ? { roles: input.roles } : {}),
  });
  const selectedSet = new Set(selectedIds);
  const selectedRoles = osDeclaration.roles.filter((role) => selectedSet.has(role.id));
  const options = await readDevStandHostOptions(input, driver);
  const { canonicalRepoRoot } = options;
  const identity = await resolveDevStandHostIdentity(options, driver);
  const resolvedExecutables = await resolveDevStandRoleExecutables({
    roles: selectedRoles,
    canonicalRepoRoot,
    lookup: options.effective,
    driver,
    identity,
    mode: 'observe',
  });

  const plan =
    driver.platform === 'darwin'
      ? toExplainRenderedPlan(
          await renderDevStandLaunchdPlan({
            declaration: osDeclaration,
            selectedRoleIds: selectedIds,
            canonicalRepoRoot,
            user: identity.user,
            group: identity.group,
            identity,
            resolvedExecutables,
            driver,
            includeEnvFiles: false,
          }),
          osDeclaration.slice,
        )
      : renderDevStandPlan({
          declaration: osDeclaration,
          selectedRoleIds: selectedIds,
          repoRoot: canonicalRepoRoot,
          namesPlace: driver.stateRoot,
          user: identity.user,
          group: identity.group,
          resolvedExecutables,
        });

  const stopWaves = processStopWaves(
    osDeclaration.roles.map((role) => ({
      name: role.id,
      dependsOn: dependencyRoleIds(role),
    })),
    selectedSet,
  );
  const startWaves = [...stopWaves].reverse();

  return { plan, startWaves, stopWaves };
}

/**
 * Preflight every ownership, shadowing, `envFile`, and executable guard across all roles before
 * writing a single file, then atomically reconcile units, reload systemd, enable units, sync
 * the settings `pause-stands` and `keep-stands`, and check `outside-queue`.
 */
export async function applyDevStand(input: {
  declaration: DevStandDeclaration;
  repoRoot: string;
  profile?: string;
  roles?: readonly string[];
  driver?: DevStandHostDriver;
  user?: string;
  group?: string;
  allowRoot?: boolean;
  bunPath?: string;
  syncMemoryPolicy?: boolean;
  hostDefaults?: DevStandHostDefaults | null;
}): Promise<ApplyDevStandResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertSupportedHost(driver, 'apply');
  assertRootForSystemUnitDir(driver, 'apply');
  const osDeclaration = filterDevStandForPlatform(input.declaration, driver.platform);
  const selectedIds = selectDevStandRoleIdsForProfile({
    osDeclaration,
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
    ...(input.roles !== undefined ? { roles: input.roles } : {}),
  });
  if (driver.platform === 'darwin') {
    return await applyLaunchdDevStand({
      ...input,
      declaration: osDeclaration,
      selectedRoleIds: selectedIds,
      driver,
    });
  }

  const selectedSet = new Set(selectedIds);
  const selectedRoles = osDeclaration.roles.filter((role) => selectedSet.has(role.id));
  const roleById = new Map(osDeclaration.roles.map((role) => [role.id, role]));
  const options = await readDevStandHostOptions(input, driver);
  const { canonicalRepoRoot } = options;
  const identity = await resolveDevStandHostIdentity(options, driver);
  const resolvedExecutables = await resolveDevStandRoleExecutables({
    roles: selectedRoles,
    canonicalRepoRoot,
    lookup: options.effective,
    driver,
    identity,
    mode: 'verify',
  });
  await verifyDevStandEnvFiles({
    declaration: osDeclaration,
    roles: selectedRoles,
    canonicalRepoRoot,
    identity,
  });

  const plan = renderDevStandPlan({
    declaration: osDeclaration,
    selectedRoleIds: selectedIds,
    repoRoot: canonicalRepoRoot,
    namesPlace: driver.stateRoot,
    user: identity.user,
    group: identity.group,
    resolvedExecutables,
  });

  const slicePath = path.join(driver.systemdUnitDir, plan.slice.unit);
  const sliceRead = await readBoundedRegularFileNoFollow(slicePath);
  if (sliceRead.status === 'refused') {
    throw new DevStandRunnerRefusal(
      'dev-stand-ownership-refused',
      `slice unit ${sliceRead.detail}`,
    );
  }

  const existingByUnit = new Map<string, Uint8Array | null>();
  const absentUnits: string[] = [];
  const unitFiles = devStandUnitFiles(plan);
  for (const unitPlan of unitFiles) {
    const unitPath = path.join(driver.systemdUnitDir, unitPlan.unit);
    const read = await readBoundedRegularFileNoFollow(unitPath);
    if (read.status === 'refused') {
      throw new DevStandRunnerRefusal('dev-stand-ownership-refused', read.detail);
    }
    if (read.status === 'present') {
      verifyDevStandOwnership({
        unitPath,
        declarationId: input.declaration.id,
        roleId: unitPlan.roleId,
        canonicalRepoRoot,
        bytes: read.bytes,
      });
      existingByUnit.set(unitPlan.unit, read.bytes);
    } else {
      existingByUnit.set(unitPlan.unit, null);
      absentUnits.push(unitPlan.unit);
    }
  }

  if (absentUnits.length > 0) {
    const hostSnapshots = await driver.showUnits(absentUnits);
    for (const unit of absentUnits) {
      await verifyNoHostUnitShadowing({
        unit,
        systemdUnitDir: driver.systemdUnitDir,
        vendorUnitDirs: driver.vendorUnitDirs,
        showUnit: async (name) => hostSnapshots.get(name) ?? null,
      });
    }
  }

  /* Every unit is judged before the first is written, so a refusal leaves the directory as it was. */
  for (const unitPlan of unitFiles)
    refuseHostUnitHidingItsPaths(
      path.join(driver.systemdUnitDir, unitPlan.unit),
      unitPlan.contents,
    );
  await mkdir(driver.systemdUnitDir, { recursive: true });
  const sliceCreated = sliceRead.status === 'absent';
  if (sliceCreated) {
    await writeFileAtomic(slicePath, plan.slice.contents, {
      mode: 0o644,
      durability: 'directory',
    });
  }

  await writeLaunchFiles(driver.stateRoot, plan.units);
  const appliedUnits: AppliedDevStandUnit[] = [];
  for (const unitPlan of unitFiles) {
    const unitPath = path.join(driver.systemdUnitDir, unitPlan.unit);
    const existingBytes = existingByUnit.get(unitPlan.unit) ?? null;
    const existingSha = existingBytes === null ? null : sha256Hex(existingBytes);
    let action: AppliedDevStandUnit['action'];
    if (existingSha === null) {
      await writeFileAtomic(unitPath, unitPlan.contents, {
        mode: 0o644,
        durability: 'directory',
      });
      action = 'created';
    } else if (existingSha !== unitPlan.contentSha256) {
      await writeFileAtomic(unitPath, unitPlan.contents, {
        mode: 0o644,
        durability: 'directory',
      });
      action = 'updated';
    } else {
      action = 'unchanged';
    }
    appliedUnits.push({
      roleId: unitPlan.roleId,
      unit: unitPlan.unit,
      path: unitPath,
      action,
      contentSha256: unitPlan.contentSha256,
    });
  }

  requireSystemctlZero(
    await driver.runSystemctl(['daemon-reload']),
    'systemctl daemon-reload',
  );
  for (const { unit, environmentFile } of plan.units)
    await removeEarlierServiceEnvironmentFiles(
      devStandNamePlace(driver.stateRoot, unit),
      environmentFile,
    );
  /*
   * A unit installed now starts at boot; one that was there keeps what it had, so a role
   * `down --persist` left off is not turned back on by reconciling its stand. A scheduled role's
   * service has no install section: its timer is what is enabled.
   */
  const created = new Set(
    appliedUnits.flatMap((entry) => (entry.action === 'created' ? [entry.unit] : [])),
  );
  const updated = new Set(
    appliedUnits.flatMap((entry) => (entry.action === 'updated' ? [entry.unit] : [])),
  );
  const installed = plan.units
    .filter((entry) => {
      const role = roleById.get(entry.roleId);
      if (role?.boot === 'manual') return false;
      return (
        created.has(entry.unit) ||
        (entry.timer !== undefined &&
          entry.timer !== null &&
          created.has(entry.timer.unit))
      );
    })
    .map((entry) => entry.timer?.unit ?? entry.unit);
  if (installed.length > 0) {
    requireSystemctlZero(
      await driver.runSystemctl(['enable', '--', ...installed]),
      `systemctl enable ${installed.join(' ')}`,
    );
  }
  const manualUpdated = plan.units
    .filter((entry) => {
      const role = roleById.get(entry.roleId);
      if (role?.boot !== 'manual') return false;
      return (
        updated.has(entry.unit) ||
        (entry.timer !== undefined &&
          entry.timer !== null &&
          updated.has(entry.timer.unit))
      );
    })
    .map((entry) => entry.timer?.unit ?? entry.unit);
  if (manualUpdated.length > 0) {
    requireSystemctlZero(
      await driver.runSystemctl(['disable', '--', ...manualUpdated]),
      `systemctl disable ${manualUpdated.join(' ')}`,
    );
  }
  const allOsUnits = osDeclaration.roles.flatMap((role) =>
    devStandRoleUnits(osDeclaration.id, role),
  );

  const memoryPolicy = await syncReleaseMemoryForDevStand({
    action: 'apply',
    declaration: osDeclaration,
    policyDir: driver.policyDir,
    explicitSync: Boolean(input.syncMemoryPolicy),
    platform: driver.platform,
    ...(driver.releaseMemoryJudges !== undefined
      ? { liveJudge: driver.releaseMemoryJudges }
      : {}),
  });

  const outsideQueue = await checkOutsideQueueForDevStand({
    slice: osDeclaration.slice,
    policyDir: driver.policyDir,
    platform: driver.platform,
  });

  const staleUnits = await findStaleDevStandUnits({
    systemdUnitDir: driver.systemdUnitDir,
    declarationId: osDeclaration.id,
    canonicalRepoRoot,
    declaredUnits: new Set(allOsUnits),
    declaredRoleIds: new Set(osDeclaration.roles.map((role) => role.id)),
  });

  const warnings: string[] = [...memoryPolicy.warnings];
  if (outsideQueue.warning !== null) warnings.push(outsideQueue.warning);
  for (const stale of staleUnits) {
    warnings.push(
      `stale unit "${stale.unit}" (removed role "${stale.roleId}") remains in ${driver.systemdUnitDir}`,
    );
  }

  return {
    id: input.declaration.id,
    repoRoot: canonicalRepoRoot,
    slice: {
      unit: plan.slice.unit,
      path: slicePath,
      action: sliceCreated ? 'created' : 'preserved',
    },
    units: appliedUnits,
    staleUnits,
    memoryPolicy,
    outsideQueue,
    warnings,
  };
}
