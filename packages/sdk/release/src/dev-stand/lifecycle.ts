import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import {
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
  resolveDevStandRoleUnit,
} from './contract.ts';
import type { DevStandHostDefaults } from './host-defaults-contract.ts';
import {
  assertRootForSystemUnitDir,
  assertSupportedHost,
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
  requireSystemctlZero,
} from './host-driver.ts';
import { launchFilesInPlace } from './launch-files.ts';
import {
  restartLaunchdDevStand,
  startLaunchdDevStandRoles,
} from './launchd-lifecycle.ts';
import { resolveLaunchdDomain } from './launchd-plan.ts';
import {
  assertSelectedLaunchdPlistsOwned,
  needsLaunchdApply,
} from './launchd-reconcile.ts';
import {
  assertSelectedUnitsOwned,
  type DownDevStandResult,
  downDevStand,
} from './lifecycle-down.ts';
import {
  activePauseHoldByUnit,
  computeDesiredDevStandPlan,
  type DevStandPauseHold,
} from './observe.ts';
import { readBoundedRegularFileNoFollow } from './ownership.ts';
import {
  filterDevStandForPlatform,
  selectDevStandRoleIdsForProfile,
  withDependencies,
} from './profile-selection.ts';
import { type ApplyDevStandResult, applyDevStand } from './reconcile.ts';
import { devStandUnitFiles } from './render.ts';
import { assertRolePortsAreFree } from './role-ports.ts';
import { devStandInstalledUnit } from './role-units.ts';
import { runsEarlierUnitDefinition } from './running-definition.ts';
import {
  type DevStandHostOptions,
  readDevStandHostOptions,
  resolveDevStandHostIdentity,
  resolveDevStandRoleExecutables,
  verifyDevStandEnvFiles,
} from './stand-options.ts';
import { type DevStandRolesStarted, startDevStandRoles } from './start-roles.ts';

/** Result of `upDevStand`. */
export interface UpDevStandResult extends DevStandRolesStarted {
  id: string;
  applied: ApplyDevStandResult | null;
  warnings: string[];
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
  profile?: string;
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

async function verifySelectedRolesBeforeStart(
  input: DevStandUpInput,
  options: DevStandHostOptions,
  selectedRoles: readonly DevStandRole[],
  driver: DevStandHostDriver,
): Promise<void> {
  const identity = await resolveDevStandHostIdentity(options, driver);
  await resolveDevStandRoleExecutables({
    roles: selectedRoles,
    canonicalRepoRoot: options.canonicalRepoRoot,
    lookup: options.effective,
    driver,
    identity,
    mode: 'verify',
  });
  await verifyDevStandEnvFiles({
    declaration: input.declaration,
    roles: selectedRoles,
    canonicalRepoRoot: options.canonicalRepoRoot,
    identity,
  });
}

async function reconcileBeforeUpIfNeeded(
  input: DevStandUpInput,
  osDeclaration: DevStandDeclaration,
  options: DevStandHostOptions,
  selectedIds: readonly string[],
  roleById: ReadonlyMap<string, DevStandRole>,
  driver: DevStandHostDriver,
): Promise<ApplyDevStandResult | null> {
  const { canonicalRepoRoot, effective, hostDefaults } = options;
  if (input.noApply) {
    if (driver.platform === 'darwin') {
      const domain = await resolveLaunchdDomain(driver);
      const missingPlists = await assertSelectedLaunchdPlistsOwned({
        declaration: osDeclaration,
        selectedIds,
        roleById,
        canonicalRepoRoot,
        driver,
        domain,
      });
      if (missingPlists.length > 0) {
        throw new DevStandRunnerRefusal(
          'dev-stand-command-failed',
          `LaunchAgent plist(s) not installed in ${driver.launchdAgentsDir}: ${missingPlists.join(', ')}; run \`devkit dev apply\` or omit --no-apply`,
        );
      }
      return null;
    }
    const missingUnits = await assertSelectedUnitsOwned(
      osDeclaration,
      selectedIds,
      roleById,
      canonicalRepoRoot,
      driver,
    );
    if (missingUnits.length > 0) {
      throw new DevStandRunnerRefusal(
        'dev-stand-command-failed',
        `unit(s) not installed in ${driver.systemdUnitDir}: ${missingUnits.join(', ')}; run \`devkit dev apply\` or omit --no-apply`,
      );
    }
    return null;
  }

  /* Only what is started and what it depends on: a unit written for another role starts at boot. */
  const reconcileRoleIds = withDependencies(osDeclaration, selectedIds);
  const applyInput = {
    declaration: osDeclaration,
    roles: reconcileRoleIds,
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

  if (driver.platform === 'darwin') {
    const needsApply = await needsLaunchdApply({
      declaration: osDeclaration,
      selectedRoleIds: reconcileRoleIds,
      options,
      driver,
    });
    return needsApply ? await applyDevStand(applyInput) : null;
  }

  const desiredPlan = await computeDesiredDevStandPlan({
    declaration: osDeclaration,
    selectedRoleIds: reconcileRoleIds,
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
  let needsApply =
    sliceRead.status !== 'present' ||
    !(await launchFilesInPlace(driver.stateRoot, desiredPlan.units));
  if (!needsApply) {
    for (const unitPlan of devStandUnitFiles(desiredPlan)) {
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
  assertSupportedHost(driver, 'up');
  assertRootForSystemUnitDir(driver, 'up');

  const osDeclaration = filterDevStandForPlatform(input.declaration, driver.platform);
  const selectedIds = selectDevStandRoleIdsForProfile({
    osDeclaration,
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
    ...(input.roles !== undefined ? { roles: input.roles } : {}),
  });
  const selectedSet = new Set(selectedIds);
  const roleById = new Map(osDeclaration.roles.map((role) => [role.id, role]));
  const selectedRoles = selectedIds
    .map((roleId) => roleById.get(roleId))
    .filter((role): role is DevStandRole => role !== undefined);
  await assertRolePortsAreFree({
    declaration: osDeclaration,
    roles: selectedRoles,
    driver,
  });
  const options = await readDevStandHostOptions(input, driver);

  const applied = await reconcileBeforeUpIfNeeded(
    input,
    osDeclaration,
    options,
    selectedIds,
    roleById,
    driver,
  );
  if (applied === null) {
    await verifySelectedRolesBeforeStart(
      { ...input, declaration: osDeclaration },
      options,
      selectedRoles,
      driver,
    );
  }
  const warnings: string[] = applied ? [...applied.warnings] : [];
  const targetUnits = selectedRoles.map((role) =>
    resolveDevStandRoleUnit(osDeclaration.id, role),
  );
  warnings.push(...(await checkActivePauseHolds(targetUnits, driver, input.force)));

  /* A unit `apply` just rewrote runs its old definition until it is restarted: only those are. */
  const restartUnits = new Set(
    (applied?.units ?? []).flatMap((entry) =>
      entry.action === 'updated' && selectedSet.has(entry.roleId) ? [entry.unit] : [],
    ),
  );
  /* One rewritten while another role was started still runs its old definition; launchd's are asked per role. */
  if (driver.platform !== 'darwin') {
    const live = await driver.showUnits(targetUnits);
    for (const unit of targetUnits)
      if (
        await runsEarlierUnitDefinition(
          path.join(driver.systemdUnitDir, unit),
          live.get(unit),
        )
      )
        restartUnits.add(unit);
  }
  const started =
    driver.platform === 'darwin'
      ? await startLaunchdDevStandRoles({
          declaration: osDeclaration,
          selectedIds,
          driver,
          restartUnits,
        })
      : await startDevStandRoles({
          declaration: osDeclaration,
          selectedIds,
          driver,
          restartUnits,
        });
  if (driver.platform !== 'darwin') {
    /* Auto-boot roles started by hand start at boot again; manual roles stay disabled at boot. */
    const bootUnits = selectedRoles
      .filter((role) => role.boot !== 'manual')
      .map((role) => devStandInstalledUnit(osDeclaration.id, role));
    if (bootUnits.length > 0) {
      requireSystemctlZero(
        await driver.runSystemctl(['enable', '--', ...bootUnits]),
        `systemctl enable ${bootUnits.join(' ')}`,
      );
    }
  }
  return { id: osDeclaration.id, applied, ...started, warnings };
}

/** Stop selected roles in stop-wave order, then start them again in start-wave order. */
export async function restartDevStand(
  input: DevStandUpInput,
): Promise<RestartDevStandResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertSupportedHost(driver, 'restart');
  assertRootForSystemUnitDir(driver, 'restart');
  const osDeclaration = filterDevStandForPlatform(input.declaration, driver.platform);
  const options = await readDevStandHostOptions(input, driver);
  const selectedIds = selectDevStandRoleIdsForProfile({
    osDeclaration,
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
    ...(input.roles !== undefined ? { roles: input.roles } : {}),
  });
  const roleById = new Map(osDeclaration.roles.map((role) => [role.id, role]));
  const selectedRoles = selectedIds
    .map((roleId) => roleById.get(roleId))
    .filter((role): role is DevStandRole => role !== undefined);
  await assertRolePortsAreFree({
    declaration: osDeclaration,
    roles: selectedRoles,
    driver,
  });
  await verifySelectedRolesBeforeStart(
    { ...input, declaration: osDeclaration },
    options,
    selectedRoles,
    driver,
  );
  const targetUnits = selectedRoles.map((role) =>
    resolveDevStandRoleUnit(osDeclaration.id, role),
  );
  const pauseWarnings = await checkActivePauseHolds(targetUnits, driver, input.force);

  if (driver.platform === 'darwin') {
    return await restartLaunchdDevStand({
      declaration: osDeclaration,
      canonicalRepoRoot: options.canonicalRepoRoot,
      selectedIds,
      driver,
      reconcile: () =>
        reconcileBeforeUpIfNeeded(
          input,
          osDeclaration,
          options,
          selectedIds,
          roleById,
          driver,
        ),
      warnings: pauseWarnings,
    });
  }

  const down = await downDevStand({
    declaration: osDeclaration,
    repoRoot: input.repoRoot,
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
    ...(input.roles !== undefined ? { roles: input.roles } : {}),
    driver,
  });
  const up = await upDevStand({
    ...input,
    declaration: osDeclaration,
    driver,
    hostDefaults: options.hostDefaults,
  });
  return { id: osDeclaration.id, down, up };
}
