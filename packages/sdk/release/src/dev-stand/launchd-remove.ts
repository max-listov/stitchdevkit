import { realpath, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent, statOrNull } from '../../../src/fs-presence.ts';
import { removeEmptyDir } from '../../../src/legacy-consumer-cleanup.ts';
import { processStopWaves } from '../process/process-stop-order.ts';
import { removeJobNames } from '../process/run-process-names.ts';
import { stopLaunchdAgent } from '../supervisor/launchd-managed-agent.ts';
import { type DevStandDeclaration, DevStandRunnerRefusal } from './contract.ts';
import type { DevStandHostDriver } from './host-driver.ts';
import {
  devStandLaunchdRolePaths,
  findStaleLaunchdDevStandPlists,
  resolveLaunchdDomain,
  rethrowLaunchdRefusal,
  verifyLaunchdDevStandOwnership,
} from './launchd-plan.ts';
import { refuseIfForeignLoadedLabel } from './launchd-reconcile.ts';
import { readBoundedRegularFileNoFollow } from './ownership.ts';
import { syncReleaseMemoryForDevStand } from './policy-sync.ts';
import { refuseRemovingWhatOthersNeed } from './profile-selection.ts';
import type { RemoveDevStandResult } from './remove.ts';
import { dependencyRoleIds } from './role-dependencies.ts';

/**
 * Preflight ownership across all OS roles on macOS, boot out all loaded roles in reverse
 * dependency wave order (plus any stale plists for this stand+root), unlink owned `.plist`
 * files, and skip Linux policy files cleanly.
 */
export async function removeLaunchdDevStand(input: {
  readonly declaration: DevStandDeclaration;
  /** The roles that go; the leftovers of roles nobody declares any more go with the whole stand only. */
  readonly removed: ReadonlySet<string>;
  readonly repoRoot: string;
  readonly driver: DevStandHostDriver;
  readonly syncMemoryPolicy?: boolean;
}): Promise<RemoveDevStandResult> {
  const { declaration: whole, removed, driver } = input;
  await refuseRemovingWhatOthersNeed({
    osDeclaration: whole,
    removed,
    installed: async (role) =>
      (await statOrNull(devStandLaunchdRolePaths(whole.id, role, driver).plistPath)) !==
      null,
  });
  const declaration = {
    ...whole,
    roles: whole.roles.filter(({ id }) => removed.has(id)),
  };
  const canonicalRepoRoot = await realpath(input.repoRoot);
  const domain = await resolveLaunchdDomain(driver);
  const roleById = new Map(declaration.roles.map((role) => [role.id, role]));
  const pathsByRole = new Map(
    declaration.roles.map((role) => [
      role.id,
      devStandLaunchdRolePaths(declaration.id, role, driver),
    ]),
  );

  const presentRoleIds = new Set<string>();
  const alreadyAbsentUnits: string[] = [];
  for (const role of declaration.roles) {
    const paths = pathsByRole.get(role.id);
    if (paths === undefined) continue;
    const read = await readBoundedRegularFileNoFollow(paths.plistPath);
    if (read.status === 'refused') {
      throw new DevStandRunnerRefusal('dev-stand-ownership-refused', read.detail);
    }
    if (read.status === 'present') {
      verifyLaunchdDevStandOwnership({
        plistPath: paths.plistPath,
        declarationId: declaration.id,
        roleId: role.id,
        canonicalRepoRoot,
        bytes: read.bytes,
      });
      await refuseIfForeignLoadedLabel({
        domain,
        paths,
        driver,
        allowOwnedPlist: true,
      });
      presentRoleIds.add(role.id);
    } else {
      await refuseIfForeignLoadedLabel({
        domain,
        paths,
        driver,
        allowOwnedPlist: false,
      });
      alreadyAbsentUnits.push(paths.unit);
    }
  }

  const stalePlists =
    removed.size < whole.roles.length
      ? []
      : await findStaleLaunchdDevStandPlists({
          launchdAgentsDir: driver.launchdAgentsDir,
          declarationId: declaration.id,
          canonicalRepoRoot,
          declaredPlistFilenames: new Set(
            [...pathsByRole.values()].map((entry) => entry.plistFilename),
          ),
          declaredRoleIds: new Set(declaration.roles.map((role) => role.id)),
        });

  const stopWaves = processStopWaves(
    declaration.roles.map((role) => ({
      name: role.id,
      dependsOn: dependencyRoleIds(role).filter((id) => removed.has(id)),
    })),
    removed,
  );

  const stoppedWaves: string[][] = [];
  for (const wave of stopWaves) {
    const waveStopped: string[] = [];
    for (const roleId of wave) {
      const role = roleById.get(roleId);
      const paths = pathsByRole.get(roleId);
      if (role === undefined || paths === undefined) continue;
      if (!presentRoleIds.has(roleId)) continue;
      try {
        const result = await stopLaunchdAgent({
          domain,
          label: paths.label,
          plistPath: paths.plistPath,
          runLaunchctl: driver.runLaunchctl,
          ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
        });
        if (result.wasLoaded) waveStopped.push(paths.unit);
      } catch (error) {
        rethrowLaunchdRefusal(error);
      }
    }
    if (waveStopped.length > 0) stoppedWaves.push(waveStopped);
  }

  const removedUnits: string[] = [];
  for (const role of declaration.roles) {
    const paths = pathsByRole.get(role.id);
    if (paths === undefined || !presentRoleIds.has(role.id)) continue;
    await orNullWhenAbsent(() => unlink(paths.plistPath));
    /* systemd keeps the journal of a unit by its own bounds; a file here has nobody to remove it later. */
    await rm(paths.logPath, { force: true });
    await removeEmptyDir(path.dirname(paths.logPath));
    removedUnits.push(paths.unit);
  }
  for (const stale of stalePlists) {
    try {
      const result = await stopLaunchdAgent({
        domain,
        label: stale.label,
        plistPath: stale.path,
        runLaunchctl: driver.runLaunchctl,
        ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
      });
      if (result.wasLoaded) stoppedWaves.push([stale.unit]);
    } catch (error) {
      rethrowLaunchdRefusal(error);
    }
    await orNullWhenAbsent(() => unlink(stale.path));
    removedUnits.push(stale.unit);
  }
  await removeJobNames(
    [
      ...[...presentRoleIds].map((roleId) => pathsByRole.get(roleId)?.label ?? ''),
      ...stalePlists.map((stale) => stale.label),
    ],
    { home: driver.homeDir },
  );

  const memoryPolicy = await syncReleaseMemoryForDevStand({
    action: 'remove',
    declaration,
    policyDir: driver.policyDir,
    explicitSync: Boolean(input.syncMemoryPolicy),
    platform: driver.platform,
  });

  return {
    id: declaration.id,
    repoRoot: canonicalRepoRoot,
    stoppedWaves,
    removedUnits,
    alreadyAbsentUnits,
    memoryPolicy,
    warnings: [...memoryPolicy.warnings],
  };
}
