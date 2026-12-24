import { mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { existingLaunchdOwner } from '../supervisor/launchd-application.ts';
import { recordPendingLaunchdDefinition } from '../supervisor/launchd-loaded-definition.ts';
import {
  requireLaunchctlZero,
  sameLaunchdPlistPath,
  stopLaunchdAgent,
} from '../supervisor/launchd-managed-agent.ts';
import { inspectLaunchdAgent } from '../supervisor/launchd-managed-inspect.ts';
import { parseLaunchdDevStandOwnership } from '../supervisor/launchd-managed-ownership.ts';
import { requireConsistentLaunchdJob } from '../supervisor/launchd-signed-launcher.ts';
import {
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
} from './contract.ts';
import type { DevStandHostDefaults } from './host-defaults-contract.ts';
import type { DevStandHostDriver } from './host-driver.ts';
import {
  type DevStandLaunchdRolePaths,
  devStandLaunchdRolePaths,
  findStaleLaunchdDevStandPlists,
  renderDevStandLaunchdPlan,
  resolveLaunchdDomain,
  rethrowLaunchdRefusal,
  verifyLaunchdDevStandOwnership,
} from './launchd-plan.ts';
import { readBoundedRegularFileNoFollow } from './ownership.ts';
import {
  checkOutsideQueueForDevStand,
  syncReleaseMemoryForDevStand,
} from './policy-sync.ts';
import type { ApplyDevStandResult } from './reconcile.ts';
import {
  type DevStandHostOptions,
  readDevStandHostOptions,
  resolveDevStandHostIdentity,
  resolveDevStandRoleExecutables,
  verifyDevStandEnvFiles,
} from './stand-options.ts';

const LAUNCHD_PLIST_MODE = 0o600;

export async function refuseIfForeignLoadedLabel(input: {
  readonly domain: string;
  readonly paths: DevStandLaunchdRolePaths;
  readonly driver: DevStandHostDriver;
  readonly allowOwnedPlist: boolean;
}): Promise<void> {
  let inspection: Awaited<ReturnType<typeof inspectLaunchdAgent>>;
  try {
    inspection = await inspectLaunchdAgent({
      domain: input.domain,
      label: input.paths.label,
      runLaunchctl: input.driver.runLaunchctl,
      readProcessMetrics: input.driver.readLaunchdProcessMetrics,
    });
  } catch (error) {
    rethrowLaunchdRefusal(error);
  }
  if (!inspection.loaded) return;
  if (
    input.allowOwnedPlist &&
    sameLaunchdPlistPath(inspection.plistPath, input.paths.plistPath)
  ) {
    return;
  }
  const context = input.allowOwnedPlist
    ? `expected "${input.paths.plistPath}"`
    : `while ${input.paths.plistPath} is absent`;
  throw new DevStandRunnerRefusal(
    'dev-stand-ownership-refused',
    `launchd job ${input.domain}/${input.paths.label} is already loaded from "${inspection.plistPath ?? '<unknown>'}" (${context}); refusing to shadow or control a foreign LaunchAgent`,
  );
}

/**
 * Preflight ownership, executables, and `.env` files across selected roles on macOS, write owned
 * LaunchAgent `.plist` files atomically with mode `0o600`, stop and unlink stale `.plist` files
 * for roles no longer declared on macOS (without touching sibling profiles), and skip Linux policy
 * files cleanly.
 */
export async function applyLaunchdDevStand(input: {
  readonly declaration: DevStandDeclaration;
  readonly selectedRoleIds?: readonly string[];
  readonly repoRoot: string;
  readonly driver: DevStandHostDriver;
  readonly user?: string;
  readonly group?: string;
  readonly allowRoot?: boolean;
  readonly bunPath?: string;
  readonly syncMemoryPolicy?: boolean;
  readonly hostDefaults?: DevStandHostDefaults | null;
}): Promise<ApplyDevStandResult> {
  const { declaration, driver } = input;
  const selectedIds = input.selectedRoleIds ?? declaration.roles.map((role) => role.id);
  const selectedSet = new Set(selectedIds);
  const selectedRoles = declaration.roles.filter((role) => selectedSet.has(role.id));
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
    declaration,
    roles: selectedRoles,
    canonicalRepoRoot,
    identity,
  });

  const plan = await renderDevStandLaunchdPlan({
    declaration,
    selectedRoleIds: selectedIds,
    canonicalRepoRoot,
    user: identity.user,
    group: identity.group,
    identity,
    resolvedExecutables,
    driver,
    includeEnvFiles: true,
  });

  const domain = await resolveLaunchdDomain(driver);
  const existingByRole = new Map<string, Uint8Array | null>();

  /* Preflight every selected role before writing or removing a single file on disk. */
  for (const entry of plan.roles) {
    const read = await readBoundedRegularFileNoFollow(entry.plistPath);
    if (read.status === 'refused') {
      throw new DevStandRunnerRefusal('dev-stand-ownership-refused', read.detail);
    }
    if (read.status === 'present') {
      verifyLaunchdDevStandOwnership({
        plistPath: entry.plistPath,
        declarationId: declaration.id,
        roleId: entry.roleId,
        canonicalRepoRoot,
        bytes: read.bytes,
      });
      try {
        const xml = new TextDecoder().decode(read.bytes);
        requireConsistentLaunchdJob(xml, await existingLaunchdOwner(xml, plan.launcher));
      } catch (error) {
        rethrowLaunchdRefusal(error);
      }
      await refuseIfForeignLoadedLabel({
        domain,
        paths: entry,
        driver,
        allowOwnedPlist: true,
      });
      existingByRole.set(entry.roleId, read.bytes);
    } else {
      await refuseIfForeignLoadedLabel({
        domain,
        paths: entry,
        driver,
        allowOwnedPlist: false,
      });
      existingByRole.set(entry.roleId, null);
    }
  }

  await mkdir(driver.launchdAgentsDir, { recursive: true });
  const logDirs = new Set(plan.roles.map((entry) => path.dirname(entry.logPath)));
  for (const logDir of logDirs) {
    await mkdir(logDir, { recursive: true });
  }

  const roleById = new Map(selectedRoles.map((role) => [role.id, role]));
  const appliedUnits: ApplyDevStandResult['units'] = [];
  for (const entry of plan.roles) {
    const existingBytes = existingByRole.get(entry.roleId) ?? null;
    const existingSha = existingBytes === null ? null : sha256Hex(existingBytes);
    let action: ApplyDevStandResult['units'][number]['action'];
    if (existingSha === null) {
      await writeFileAtomic(entry.plistPath, entry.contents, {
        mode: LAUNCHD_PLIST_MODE,
        durability: 'directory',
      });
      action = 'created';
    } else if (existingSha !== entry.contentSha256) {
      await writeFileAtomic(entry.plistPath, entry.contents, {
        mode: LAUNCHD_PLIST_MODE,
        durability: 'directory',
      });
      await recordPendingLaunchdDefinition(driver.stateRoot, entry.label);
      action = 'updated';
    } else {
      action = 'unchanged';
    }
    const roleBoot = roleById.get(entry.roleId)?.boot ?? 'auto';
    if (roleBoot === 'manual' && (action === 'created' || action === 'updated')) {
      const service = `${domain}/${entry.label}`;
      try {
        const disabled = await driver.runLaunchctl(['disable', service]);
        requireLaunchctlZero(disabled, `launchctl disable ${service}`);
      } catch (error) {
        rethrowLaunchdRefusal(error);
      }
    } else if (
      roleBoot === 'auto' &&
      existingBytes !== null &&
      parseLaunchdDevStandOwnership(existingBytes)?.boot === 'manual'
    ) {
      /* Only a role that was manual is turned on: one `down --persist` left off stays off. */
      const service = `${domain}/${entry.label}`;
      try {
        const enabled = await driver.runLaunchctl(['enable', service]);
        requireLaunchctlZero(enabled, `launchctl enable ${service}`);
      } catch (error) {
        rethrowLaunchdRefusal(error);
      }
    }
    appliedUnits.push({
      roleId: entry.roleId,
      unit: entry.unit,
      path: entry.plistPath,
      action,
      contentSha256: entry.contentSha256,
    });
  }

  /* Stale cleanup compares against ALL roles declared for macOS, never a narrowed --profile subset. */
  const allOsPlistFilenames = new Set(
    declaration.roles.map(
      (role) => devStandLaunchdRolePaths(declaration.id, role, driver).plistFilename,
    ),
  );
  const stalePlists = await findStaleLaunchdDevStandPlists({
    launchdAgentsDir: driver.launchdAgentsDir,
    declarationId: declaration.id,
    canonicalRepoRoot,
    declaredPlistFilenames: allOsPlistFilenames,
    declaredRoleIds: new Set(declaration.roles.map((role) => role.id)),
  });
  for (const stale of stalePlists) {
    try {
      await stopLaunchdAgent({
        domain,
        label: stale.label,
        plistPath: stale.path,
        runLaunchctl: driver.runLaunchctl,
        ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
      });
    } catch (error) {
      rethrowLaunchdRefusal(error);
    }
    await orNullWhenAbsent(() => unlink(stale.path));
  }

  const memoryPolicy = await syncReleaseMemoryForDevStand({
    action: 'apply',
    declaration,
    policyDir: driver.policyDir,
    stateRoot: driver.stateRoot,
    explicitSync: Boolean(input.syncMemoryPolicy),
    platform: driver.platform,
    ...(driver.now !== undefined ? { now: driver.now } : {}),
  });
  const outsideQueue = await checkOutsideQueueForDevStand({
    slice: declaration.slice,
    policyDir: driver.policyDir,
    platform: driver.platform,
  });

  return {
    id: declaration.id,
    repoRoot: canonicalRepoRoot,
    slice: {
      unit: declaration.slice,
      path: driver.launchdAgentsDir,
      action: 'preserved',
    },
    units: appliedUnits,
    staleUnits: stalePlists.map(({ unit, roleId, path: filePath }) => ({
      unit,
      roleId,
      path: filePath,
    })),
    memoryPolicy,
    outsideQueue,
    warnings: [...memoryPolicy.warnings],
  };
}

/**
 * Verify that every selected role's `.plist` in `launchdAgentsDir` is owned by this stand+root
 * (or absent and not bound to a foreign loaded agent), returning missing plist filenames.
 */
export async function assertSelectedLaunchdPlistsOwned(input: {
  readonly declaration: DevStandDeclaration;
  readonly selectedIds: readonly string[];
  readonly roleById: ReadonlyMap<string, DevStandRole>;
  readonly canonicalRepoRoot: string;
  readonly driver: DevStandHostDriver;
  readonly domain: string;
}): Promise<string[]> {
  const absentPlists: string[] = [];
  for (const roleId of input.selectedIds) {
    const role = input.roleById.get(roleId);
    if (role === undefined) continue;
    const paths = devStandLaunchdRolePaths(input.declaration.id, role, input.driver);
    const read = await readBoundedRegularFileNoFollow(paths.plistPath);
    if (read.status === 'refused') {
      throw new DevStandRunnerRefusal('dev-stand-ownership-refused', read.detail);
    }
    if (read.status === 'present') {
      verifyLaunchdDevStandOwnership({
        plistPath: paths.plistPath,
        declarationId: input.declaration.id,
        roleId,
        canonicalRepoRoot: input.canonicalRepoRoot,
        bytes: read.bytes,
      });
      await refuseIfForeignLoadedLabel({
        domain: input.domain,
        paths,
        driver: input.driver,
        allowOwnedPlist: true,
      });
    } else {
      await refuseIfForeignLoadedLabel({
        domain: input.domain,
        paths,
        driver: input.driver,
        allowOwnedPlist: false,
      });
      absentPlists.push(paths.plistFilename);
    }
  }
  return absentPlists;
}

/** Determine whether any selected macOS LaunchAgent plist is missing, drifted, or accompanied by stale plists. */
export async function needsLaunchdApply(input: {
  readonly declaration: DevStandDeclaration;
  readonly selectedRoleIds?: readonly string[];
  readonly options: DevStandHostOptions;
  readonly driver: DevStandHostDriver;
}): Promise<boolean> {
  const { declaration, options, driver } = input;
  const selectedIds = input.selectedRoleIds ?? declaration.roles.map((role) => role.id);
  const selectedSet = new Set(selectedIds);
  const selectedRoles = declaration.roles.filter((role) => selectedSet.has(role.id));
  const identity = await resolveDevStandHostIdentity(options, driver);
  const resolvedExecutables = await resolveDevStandRoleExecutables({
    roles: selectedRoles,
    canonicalRepoRoot: options.canonicalRepoRoot,
    lookup: options.effective,
    driver,
    identity,
    mode: 'observe',
  });
  const desiredPlan = await renderDevStandLaunchdPlan({
    declaration,
    selectedRoleIds: selectedIds,
    canonicalRepoRoot: options.canonicalRepoRoot,
    user: identity.user,
    group: identity.group,
    identity,
    resolvedExecutables,
    driver,
    includeEnvFiles: true,
  });
  for (const entry of desiredPlan.roles) {
    const read = await readBoundedRegularFileNoFollow(entry.plistPath);
    if (read.status !== 'present' || sha256Hex(read.bytes) !== entry.contentSha256) {
      return true;
    }
  }
  const allOsPlistFilenames = new Set(
    declaration.roles.map(
      (role) => devStandLaunchdRolePaths(declaration.id, role, driver).plistFilename,
    ),
  );
  const stale = await findStaleLaunchdDevStandPlists({
    launchdAgentsDir: driver.launchdAgentsDir,
    declarationId: declaration.id,
    canonicalRepoRoot: options.canonicalRepoRoot,
    declaredPlistFilenames: allOsPlistFilenames,
    declaredRoleIds: new Set(declaration.roles.map((role) => role.id)),
  });
  return stale.length > 0;
}
