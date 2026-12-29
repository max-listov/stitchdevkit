import os from 'node:os';
import path from 'node:path';
import type { LaunchdPlistConfig } from 'stitchkit/service-host';
import { readdirOrEmpty } from '../../../src/fs-presence.ts';
import { PROCESS_NAME_ENVIRONMENT } from '../../../src/process-names.ts';
import { launchdCommandOwner } from '../supervisor/launchd-application.ts';
import {
  LaunchdAgentRefusal,
  resolveLaunchdUserDomain,
} from '../supervisor/launchd-managed-agent.ts';
import {
  type LaunchdDevStandOwnership,
  parseLaunchdDevStandOwnership,
} from '../supervisor/launchd-managed-ownership.ts';
import {
  devStandLaunchdLabel,
  devStandLaunchdPlistFilename,
  LaunchdPlistRefusal,
  type ManagedLaunchdLauncher,
  renderManagedLaunchdPlist,
  stampManagedLaunchdPlist,
} from '../supervisor/launchd-managed-plist.ts';
import { LaunchdScheduleRefusal } from '../supervisor/launchd-schedule.ts';
import {
  DEFAULT_DEV_STAND_RESTART_SEC,
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
  resolveDevStandRoleUnit,
} from './contract.ts';
import type { DevStandHostDriver } from './host-driver.ts';
import {
  type PosixAccessIdentity,
  readBoundedRegularFileNoFollow,
  verifyDevStandEnvFile,
} from './ownership.ts';
import { startOf } from './reload-contract.ts';
import { type RenderedDevStandPlan, renderDevStandSlice } from './render.ts';
import { dependencyRoleIds } from './role-dependencies.ts';

type DevStandLaunchdRoleKind = 'service' | 'job' | 'scheduled';

/** Resolved launchd label, plist path, log path, and kind for one DEV stand role on macOS. */
export interface DevStandLaunchdRolePaths {
  readonly roleId: string;
  readonly unit: string;
  readonly label: string;
  readonly plistFilename: string;
  readonly plistPath: string;
  readonly logPath: string;
  readonly kind: DevStandLaunchdRoleKind;
}

/** Deterministic rendered LaunchAgent plist for one DEV stand role on macOS. */
interface RenderedLaunchdRolePlist extends DevStandLaunchdRolePaths {
  readonly cwd: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly envFiles: readonly string[];
  readonly afterUnits: readonly string[];
  readonly contents: string;
  readonly bodyDigest: string;
  readonly contentSha256: string;
}

/** Complete rendered macOS LaunchAgent plan for a DEV stand. */
interface RenderedDevStandLaunchdPlan {
  readonly launcher: ManagedLaunchdLauncher;
  readonly id: string;
  readonly repoRoot: string;
  readonly user: string;
  readonly group: string;
  readonly roles: RenderedLaunchdRolePlist[];
}

/** Owned LaunchAgent plist belonging to this stand+checkout whose role is no longer declared. */
interface StaleLaunchdDevStandPlist {
  readonly unit: string;
  readonly roleId: string;
  readonly label: string;
  readonly path: string;
}

function devStandLaunchdRoleKind(role: DevStandRole): DevStandLaunchdRoleKind {
  if (role.job !== undefined) return 'job';
  return role.schedule !== undefined ? 'scheduled' : 'service';
}

/** Canonical per-role log file path under the driver's macOS launchd log root. */
export function devStandLaunchdLogPath(
  launchdLogRoot: string,
  standId: string,
  roleId: string,
): string {
  return path.join(launchdLogRoot, 'dev-stand', standId, `${roleId}.log`);
}

/** Derive LaunchAgent label, plist path, log path, and lifecycle kind for one stand role. */
export function devStandLaunchdRolePaths(
  declarationId: string,
  role: DevStandRole,
  driver: Pick<DevStandHostDriver, 'launchdAgentsDir' | 'launchdLogRoot'>,
): DevStandLaunchdRolePaths {
  const unit = resolveDevStandRoleUnit(declarationId, role);
  const label = devStandLaunchdLabel(unit);
  const plistFilename = devStandLaunchdPlistFilename(unit);
  return {
    roleId: role.id,
    unit,
    label,
    plistFilename,
    plistPath: path.join(driver.launchdAgentsDir, plistFilename),
    logPath: devStandLaunchdLogPath(driver.launchdLogRoot, declarationId, role.id),
    kind: devStandLaunchdRoleKind(role),
  };
}

/** Map shared launchd supervisor refusals into typed `DevStandRunnerRefusal` failures. */
export function rethrowLaunchdRefusal(error: unknown): never {
  if (error instanceof DevStandRunnerRefusal) throw error;
  if (error instanceof LaunchdAgentRefusal) {
    const code =
      error.code === 'launchd-foreign-label'
        ? 'dev-stand-ownership-refused'
        : 'dev-stand-command-failed';
    throw new DevStandRunnerRefusal(code, error.message, { cause: error });
  }
  if (error instanceof LaunchdPlistRefusal) {
    const code =
      error.code === 'launchd-env-file-invalid'
        ? 'dev-stand-env-file-unsafe'
        : 'dev-stand-declaration-invalid';
    throw new DevStandRunnerRefusal(code, error.message, { cause: error });
  }
  if (error instanceof LaunchdScheduleRefusal) {
    throw new DevStandRunnerRefusal('dev-stand-declaration-invalid', error.message, {
      cause: error,
    });
  }
  throw error;
}

/** Resolve the active macOS launchd user domain (`gui/<uid>`, `user/<uid>`, or `system`). */
export async function resolveLaunchdDomain(driver: DevStandHostDriver): Promise<string> {
  const uid = driver.effectiveUid() ?? os.userInfo().uid;
  try {
    return await resolveLaunchdUserDomain(uid, driver.runLaunchctl);
  } catch (error) {
    rethrowLaunchdRefusal(error);
  }
}

/**
 * Verify that an existing `.plist` carries a valid `stitchdevkit-dev-stand:v1` ownership marker
 * matching ALL THREE keys (`id`, `role`, and canonical `root`) before overwrite or removal.
 */
export function verifyLaunchdDevStandOwnership(input: {
  readonly plistPath: string;
  readonly declarationId: string;
  readonly roleId: string;
  readonly canonicalRepoRoot: string;
  readonly bytes: Uint8Array;
}): LaunchdDevStandOwnership {
  const parsed = parseLaunchdDevStandOwnership(input.bytes);
  if (parsed === null) {
    throw new DevStandRunnerRefusal(
      'dev-stand-ownership-refused',
      `${input.plistPath} already exists and has no valid stitchdevkit-dev-stand:v1 ownership marker`,
    );
  }
  if (
    parsed.id !== input.declarationId ||
    parsed.role !== input.roleId ||
    parsed.root !== input.canonicalRepoRoot
  ) {
    throw new DevStandRunnerRefusal(
      'dev-stand-ownership-refused',
      `${input.plistPath} is owned by stand="${parsed.id}" role="${parsed.role}" root="${parsed.root}", not stand="${input.declarationId}" role="${input.roleId}" root="${input.canonicalRepoRoot}"`,
    );
  }
  return parsed;
}

/**
 * Scan `launchdAgentsDir` for `.plist` files owned by this stand and checkout whose role is no
 * longer declared in `declaration.roles`. Symlinks and foreign plists are skipped safely.
 */
export async function findStaleLaunchdDevStandPlists(input: {
  readonly launchdAgentsDir: string;
  readonly declarationId: string;
  readonly canonicalRepoRoot: string;
  readonly declaredPlistFilenames: ReadonlySet<string>;
  readonly declaredRoleIds: ReadonlySet<string>;
}): Promise<StaleLaunchdDevStandPlist[]> {
  const entries = await readdirOrEmpty(input.launchdAgentsDir);
  const stale: StaleLaunchdDevStandPlist[] = [];
  for (const name of entries.sort()) {
    if (!name.endsWith('.plist') || input.declaredPlistFilenames.has(name)) continue;
    const candidatePath = path.join(input.launchdAgentsDir, name);
    const read = await readBoundedRegularFileNoFollow(candidatePath);
    if (read.status !== 'present') continue;
    const ownership = parseLaunchdDevStandOwnership(read.bytes);
    if (ownership === null) continue;
    if (
      ownership.id === input.declarationId &&
      ownership.root === input.canonicalRepoRoot &&
      !input.declaredRoleIds.has(ownership.role)
    ) {
      stale.push({
        unit: name,
        roleId: ownership.role,
        label: devStandLaunchdLabel(ownership.unit),
        path: candidatePath,
      });
    }
  }
  return stale;
}

function relativeEnvFilesForRole(
  declaration: DevStandDeclaration,
  role: DevStandRole,
): string[] {
  const files: string[] = [];
  if (declaration.envFile !== undefined) files.push(declaration.envFile);
  if (role.envFile !== undefined && role.envFile !== declaration.envFile) {
    files.push(role.envFile);
  }
  return files;
}

async function resolveRoleEnvFilesForLaunchd(input: {
  readonly declaration: DevStandDeclaration;
  readonly role: DevStandRole;
  readonly canonicalRepoRoot: string;
  readonly identity: PosixAccessIdentity;
  readonly includeEnvFiles: boolean;
}): Promise<{ declaredAbsolutePaths: string[]; existingVerifiedPaths: string[] }> {
  const relativeFiles = relativeEnvFilesForRole(input.declaration, input.role);
  const declaredAbsolutePaths = relativeFiles.map((relative) =>
    path.posix.join(input.canonicalRepoRoot, relative),
  );
  if (!input.includeEnvFiles || relativeFiles.length === 0) {
    return { declaredAbsolutePaths, existingVerifiedPaths: [] };
  }
  const existingVerifiedPaths: string[] = [];
  for (const relativeEnvFile of relativeFiles) {
    const check = await verifyDevStandEnvFile({
      canonicalRepoRoot: input.canonicalRepoRoot,
      relativeEnvFile,
      identity: input.identity,
    });
    if (check.status === 'verified') {
      existingVerifiedPaths.push(check.absolutePath);
    }
  }
  return { declaredAbsolutePaths, existingVerifiedPaths };
}

function keepAliveForServiceRole(role: DevStandRole): LaunchdPlistConfig['keepAlive'] {
  if (role.restart === 'always') return true;
  if (role.restart === 'no') return false;
  return { successfulExit: false };
}

/** Render stamped macOS LaunchAgent plists for every declared role of a DEV stand. */
export async function renderDevStandLaunchdPlan(input: {
  readonly declaration: DevStandDeclaration;
  readonly canonicalRepoRoot: string;
  readonly user: string;
  readonly group: string;
  readonly identity: PosixAccessIdentity;
  readonly resolvedExecutables: Readonly<Record<string, string>>;
  readonly driver: Pick<
    DevStandHostDriver,
    'homeDir' | 'launchdAgentsDir' | 'launchdLogRoot' | 'signedLaunchdLauncher'
  >;
  readonly includeEnvFiles: boolean;
  readonly selectedRoleIds?: readonly string[];
}): Promise<RenderedDevStandLaunchdPlan> {
  const { declaration, canonicalRepoRoot, driver } = input;
  const launcher = await driver.signedLaunchdLauncher();
  const roleUnitMap = new Map(
    declaration.roles.map((role) => [
      role.id,
      resolveDevStandRoleUnit(declaration.id, role),
    ]),
  );
  const selectedSet =
    input.selectedRoleIds !== undefined ? new Set(input.selectedRoleIds) : null;
  const rolesToRender =
    selectedSet === null
      ? declaration.roles
      : declaration.roles.filter((role) => selectedSet.has(role.id));

  const roles: RenderedLaunchdRolePlist[] = [];
  for (const role of rolesToRender) {
    const executable = input.resolvedExecutables[role.id];
    if (executable === undefined) {
      throw new DevStandRunnerRefusal(
        'dev-stand-executable-unsafe',
        `no resolved executable path supplied for role "${role.id}"`,
      );
    }
    const paths = devStandLaunchdRolePaths(declaration.id, role, driver);
    const cwd =
      role.cwd === '.' ? canonicalRepoRoot : path.posix.join(canonicalRepoRoot, role.cwd);
    const afterUnits = [
      ...new Set(
        dependencyRoleIds(role).map((dependencyId) => {
          const dependencyUnit = roleUnitMap.get(dependencyId);
          if (dependencyUnit === undefined) {
            throw new DevStandRunnerRefusal(
              'dev-stand-declaration-invalid',
              `role "${role.id}" depends on unknown role "${dependencyId}"`,
            );
          }
          return dependencyUnit;
        }),
      ),
    ].sort();
    const { declaredAbsolutePaths, existingVerifiedPaths } =
      await resolveRoleEnvFilesForLaunchd({
        declaration,
        role,
        canonicalRepoRoot,
        identity: input.identity,
        includeEnvFiles: input.includeEnvFiles,
      });

    const exitTimeoutSec = Math.max(1, Math.ceil(role.stopTimeoutMs / 1_000));
    const throttleInterval =
      paths.kind === 'service'
        ? Math.max(1, role.restartSec ?? DEFAULT_DEV_STAND_RESTART_SEC)
        : undefined;
    const runAtLoad = paths.kind !== 'scheduled' && role.boot !== 'manual';
    const keepAlive: LaunchdPlistConfig['keepAlive'] =
      paths.kind === 'service' ? keepAliveForServiceRole(role) : false;

    const start = startOf(role, canonicalRepoRoot);
    let xml: string;
    let stamped: ReturnType<typeof stampManagedLaunchdPlist>;
    try {
      xml = await renderManagedLaunchdPlist({
        label: paths.label,
        programArguments: [executable, ...start.args],
        launcher: await launchdCommandOwner(executable, launcher),
        workingDirectory: cwd,
        homeDir: driver.homeDir,
        repoRoot: canonicalRepoRoot,
        ...(existingVerifiedPaths.length > 0 ? { envFiles: existingVerifiedPaths } : {}),
        env: {
          ...start.environment,
          ...(role.processName === undefined
            ? {}
            : { [PROCESS_NAME_ENVIRONMENT]: role.processName }),
        },
        runAtLoad,
        keepAlive,
        ...(throttleInterval !== undefined ? { throttleInterval } : {}),
        exitTimeoutSec,
        ...(role.processType !== undefined ? { processType: role.processType } : {}),
        ...(paths.kind === 'scheduled' && role.schedule !== undefined
          ? { schedule: role.schedule.schedule }
          : {}),
        standardOutPath: paths.logPath,
        standardErrorPath: paths.logPath,
      });
      stamped = stampManagedLaunchdPlist(xml, 'dev-stand', {
        id: declaration.id,
        role: role.id,
        root: canonicalRepoRoot,
        unit: paths.unit,
        kind: paths.kind,
        logPath: paths.logPath,
        ...(declaration.deploymentEnvironment !== 'development'
          ? { environment: declaration.deploymentEnvironment }
          : {}),
        ...(role.boot !== 'auto' ? { boot: role.boot } : {}),
        ...(role.processType !== undefined ? { processType: role.processType } : {}),
      });
    } catch (error) {
      rethrowLaunchdRefusal(error);
    }

    roles.push({
      ...paths,
      cwd,
      executable,
      args: [...start.args],
      envFiles: declaredAbsolutePaths,
      afterUnits,
      contents: stamped.contents,
      bodyDigest: stamped.bodyDigest,
      contentSha256: stamped.contentSha256,
    });
  }

  return {
    launcher,
    id: declaration.id,
    repoRoot: canonicalRepoRoot,
    user: input.user,
    group: input.group,
    roles,
  };
}

/** Adapt a macOS LaunchAgent plan to `RenderedDevStandPlan` for `devkit dev explain`. */
export function toExplainRenderedPlan(
  plan: RenderedDevStandLaunchdPlan,
  slice: string,
): RenderedDevStandPlan {
  return {
    id: plan.id,
    repoRoot: plan.repoRoot,
    user: plan.user,
    group: plan.group,
    slice: renderDevStandSlice(slice),
    units: plan.roles.map((entry) => ({
      roleId: entry.roleId,
      unit: entry.unit,
      cwd: entry.cwd,
      executable: entry.executable,
      args: entry.args,
      named: null,
      envFiles: entry.envFiles,
      environmentFile: null,
      afterUnits: entry.afterUnits,
      contents: entry.contents,
      bodyDigest: entry.bodyDigest,
      contentSha256: entry.contentSha256,
      timer: null,
    })),
  };
}
