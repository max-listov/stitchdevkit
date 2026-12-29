import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { machineFolders } from '../../../src/devkit-folders.ts';
import { systemdTimerOf } from '../contract/systemd-schedule.ts';
import {
  type NamedLauncher,
  namedLauncher,
  renderExecStart,
} from '../supervisor/named-launcher.ts';
import {
  type ServiceEnvironmentFile,
  serviceEnvironmentFile,
} from '../supervisor/service-environment-file.ts';
import {
  renderRestartDirectives,
  renderServiceStartDirectives,
} from '../supervisor/systemd-unit-lifecycle.ts';
import {
  assertSingleLine,
  encodeEnvironment,
  encodeScalar,
  encodeSystemdAbsolutePath,
} from '../supervisor/systemd-unit-values.ts';
import {
  DEFAULT_DEV_STAND_RESTART_SEC,
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
  resolveDevStandRoleUnit,
} from './contract.ts';
import { extractDevStandLifecycle } from './lifecycle-contract.ts';
import { ownedByStand } from './ownership-section.ts';
import { startOf } from './reload-contract.ts';
import { dependencyRoleIds } from './role-dependencies.ts';
import { scheduledServiceDirectives, scheduledTimerLines } from './scheduled-role.ts';

const POSIX_IDENTITY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

/** Deterministic rendered systemd `.slice` unit. */
export interface RenderedDevStandSlice {
  unit: string;
  contents: string;
  contentSha256: string;
}

/** Deterministic rendered systemd `.service` unit for one DEV stand role. */
export interface RenderedDevStandUnit {
  roleId: string;
  unit: string;
  cwd: string;
  executable: string;
  args: readonly string[];
  /** The link that gives the process the name of the unit; `null` for a program with a name of its own. */
  named: NamedLauncher | null;
  envFiles: readonly string[];
  /** What the declaration gives the role, in a file of its own; `null` when it gives nothing. */
  environmentFile: ServiceEnvironmentFile | null;
  afterUnits: readonly string[];
  contents: string;
  bodyDigest: string;
  contentSha256: string;
  /** The timer that starts a scheduled role's service; `null` for a continuous role. */
  timer: RenderedDevStandTimer | null;
}

/** A scheduled role's `.timer`, owned by the stand the way its service is. */
interface RenderedDevStandTimer {
  unit: string;
  contents: string;
  contentSha256: string;
}

/** Complete pure rendering of a DEV stand's slice and role service units. */
export interface RenderedDevStandPlan {
  id: string;
  repoRoot: string;
  user: string;
  group: string;
  slice: RenderedDevStandSlice;
  units: RenderedDevStandUnit[];
}

/** Pure inputs required to render a DEV stand without consulting the host OS or systemd. */
export interface RenderDevStandPlanInput {
  declaration: DevStandDeclaration;
  /** Canonical absolute repository root path. */
  repoRoot: string;
  /** The folder of the node below which a role keeps its link and its environment; the one of this machine by default. */
  namesPlace?: string;
  /** Explicit target POSIX account name for `User=`. */
  user: string;
  /** Explicit target POSIX group name for `Group=`. */
  group: string;
  /** Resolved absolute executable path keyed by `role.id`. */
  resolvedExecutables: Readonly<Record<string, string>>;
  /** Optional subset of role IDs to render (resolving dependencies across `declaration.roles`). */
  selectedRoleIds?: readonly string[];
}

/** Validate syntax of a POSIX user or group name without performing host lookups. */
export function assertValidPosixIdentitySyntax(
  value: string,
  field: 'user' | 'group',
): string {
  if (!POSIX_IDENTITY_PATTERN.test(value) || value.includes('..')) {
    throw new DevStandRunnerRefusal(
      'dev-stand-identity-invalid',
      `${field} must be an explicit POSIX name matching /^[A-Za-z_][A-Za-z0-9_.-]*$/: ${value}`,
    );
  }
  return value;
}

function assertAbsolutePosixPath(value: string, label: string): string {
  if (
    value.length === 0 ||
    !value.startsWith('/') ||
    /[\0\r\n]/.test(value) ||
    value.endsWith('\\')
  ) {
    throw new DevStandRunnerRefusal(
      'dev-stand-declaration-invalid',
      `${label} must be a single-line absolute POSIX path: ${value}`,
    );
  }
  const normalized = path.posix.normalize(value);
  return normalized.length > 1 && normalized.endsWith('/')
    ? normalized.slice(0, -1)
    : normalized;
}

function buildRolePathEnvironment(
  resolvedExecutable: string,
  roleCwd: string,
  repoRoot: string,
): string {
  const entries = [
    path.posix.dirname(resolvedExecutable),
    path.posix.join(roleCwd, 'node_modules', '.bin'),
    path.posix.join(repoRoot, 'node_modules', '.bin'),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  return [...new Set(entries)].join(':');
}

function resolveRoleEnvFiles(
  declaration: DevStandDeclaration,
  role: DevStandRole,
  repoRoot: string,
): string[] {
  const relativeFiles: string[] = [];
  if (declaration.envFile !== undefined) relativeFiles.push(declaration.envFile);
  if (role.envFile !== undefined && role.envFile !== declaration.envFile) {
    relativeFiles.push(role.envFile);
  }
  return relativeFiles.map((relative) => path.posix.join(repoRoot, relative));
}

/**
 * The `[Service]` lines of a job role: a oneshot whose success stays the unit's state
 * (`RemainAfterExit=yes`), so a role waiting for it reads `active (exited)` until the stand goes
 * down, and a start that ends otherwise is the job's failure.
 */
function jobServiceDirectives(job: NonNullable<DevStandRole['job']>): string[] {
  return ['Type=oneshot', 'RemainAfterExit=yes', `TimeoutStartSec=${job.timeoutMs}ms`];
}

/** The folder of one role below the state of the node: two stands may show the same short name. */
export function devStandNamePlace(stateRoot: string, unit: string): string {
  return path.join(stateRoot, 'dev-stand-names', unit.replace(/\.service$/, ''));
}

function renderRoleUnit(input: {
  declaration: DevStandDeclaration;
  role: DevStandRole;
  repoRoot: string;
  namesPlace: string;
  user: string;
  group: string;
  resolvedExecutable: string;
  roleUnitMap: ReadonlyMap<string, string>;
}): RenderedDevStandUnit {
  const { declaration, role, repoRoot, user, group, resolvedExecutable, roleUnitMap } =
    input;
  const unit = resolveDevStandRoleUnit(declaration.id, role);
  const run = role.schedule;
  const roleCwd = role.cwd === '.' ? repoRoot : path.posix.join(repoRoot, role.cwd);
  const envFiles = resolveRoleEnvFiles(declaration, role, repoRoot);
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

  const start = startOf(role, repoRoot);
  const argv = [resolvedExecutable, ...start.args];
  const place = devStandNamePlace(input.namesPlace, unit);
  const named = namedLauncher(place, role.processName ?? unit, resolvedExecutable);
  for (const token of argv) assertSingleLine(token, 'ExecStart argument');

  const pathEnv = buildRolePathEnvironment(resolvedExecutable, roleCwd, repoRoot);
  const environmentFile = serviceEnvironmentFile(place, start.environment);

  const linesWithoutDigest: string[] = [
    '[Unit]',
    `Description=${encodeScalar(`StitchDevKit DEV stand ${declaration.id} (${role.id})`, 'Description')}`,
    'After=network.target',
    ...afterUnits.map((depUnit) => `After=${depUnit}`),
    '',
    '[Service]',
    /* A stand's command is typically a package script (`bun run dev`): the application is its child. */
    ...(run !== undefined
      ? scheduledServiceDirectives(run)
      : role.job !== undefined
        ? jobServiceDirectives(role.job)
        : renderServiceStartDirectives(role.handshake, 'launched-child')),
    `Slice=${declaration.slice}`,
    `User=${user}`,
    `Group=${group}`,
    `WorkingDirectory=${encodeSystemdAbsolutePath(roleCwd, 'WorkingDirectory')}`,
    ...envFiles.map(
      (file) => `EnvironmentFile=-${encodeSystemdAbsolutePath(file, 'EnvironmentFile')}`,
    ),
    ...(environmentFile === null
      ? []
      : [
          `EnvironmentFile=${encodeSystemdAbsolutePath(environmentFile.path, 'EnvironmentFile')}`,
        ]),
    `Environment=${encodeEnvironment('PATH', pathEnv)}`,
    `ExecStart=${renderExecStart(argv, named)}`,
    ...(run === undefined && role.job === undefined
      ? renderRestartDirectives({
          condition: role.restart ?? 'on-failure',
          delayMs: (role.restartSec ?? DEFAULT_DEV_STAND_RESTART_SEC) * 1_000,
          backoff: role.restartBackoff,
        })
      : []),
    /* The supervisor of a role that reloads stops its program itself: a second signal would cut its requests off. */
    `KillMode=${role.reload === undefined ? 'control-group' : 'mixed'}`,
    `TimeoutStopSec=${role.stopTimeoutMs}ms`,
    ...(role.memoryMb !== undefined ? [`MemoryMax=${role.memoryMb}M`] : []),
    'StandardOutput=journal',
    'StandardError=journal',
    '',
    /* A scheduled role's service is started by its timer, which is the unit installed. */
    ...(run === undefined ? ['[Install]', 'WantedBy=multi-user.target', ''] : []),
  ];
  const lifecycle = extractDevStandLifecycle(declaration);
  const ownershipOptions = {
    environment: declaration.deploymentEnvironment,
    boot: role.boot,
  };
  const { contents, bodyDigest, contentSha256 } = ownedByStand(
    linesWithoutDigest,
    declaration.id,
    role.id,
    repoRoot,
    lifecycle,
    ownershipOptions,
  );
  const timer =
    run === undefined
      ? null
      : {
          unit: systemdTimerOf(unit),
          ...ownedByStand(
            scheduledTimerLines({
              standId: declaration.id,
              role,
              run,
              serviceUnit: unit,
            }),
            declaration.id,
            role.id,
            repoRoot,
            lifecycle,
            ownershipOptions,
          ),
        };

  return {
    roleId: role.id,
    unit,
    cwd: roleCwd,
    executable: resolvedExecutable,
    args: [...start.args],
    named,
    envFiles,
    environmentFile,
    afterUnits,
    contents,
    bodyDigest,
    contentSha256,
    timer,
  };
}

/** Every unit file a plan writes, each with the role that owns it: services and timers. */
export function devStandUnitFiles(
  plan: Pick<RenderedDevStandPlan, 'units'>,
): Array<{ roleId: string; unit: string; contents: string; contentSha256: string }> {
  return plan.units.flatMap((entry) => [
    entry,
    ...(entry.timer === null ? [] : [{ ...entry.timer, roleId: entry.roleId }]),
  ]);
}

/** Render the base systemd `.slice` unit created when absent on a host. */
export function renderDevStandSlice(slice: string): RenderedDevStandSlice {
  const contents = `${[
    '[Unit]',
    `Description=${encodeScalar(`StitchDevKit managed DEV stands slice (${slice})`, 'Description')}`,
    '',
    '[Slice]',
    'MemoryAccounting=yes',
    'CPUAccounting=yes',
    '',
  ].join('\n')}`;
  return {
    unit: slice,
    contents,
    contentSha256: sha256Hex(contents),
  };
}

/** Render all systemd `.slice` and `.service` units for a DEV stand purely without host I/O. */
export function renderDevStandPlan(input: RenderDevStandPlanInput): RenderedDevStandPlan {
  const repoRoot = assertAbsolutePosixPath(input.repoRoot, 'repoRoot');
  const user = assertValidPosixIdentitySyntax(input.user, 'user');
  const group = assertValidPosixIdentitySyntax(input.group, 'group');
  const roleUnitMap = new Map(
    input.declaration.roles.map((role) => [
      role.id,
      resolveDevStandRoleUnit(input.declaration.id, role),
    ]),
  );

  const selectedSet =
    input.selectedRoleIds !== undefined ? new Set(input.selectedRoleIds) : null;
  const rolesToRender =
    selectedSet === null
      ? input.declaration.roles
      : input.declaration.roles.filter((role) => selectedSet.has(role.id));
  const units = rolesToRender.map((role) => {
    const rawExecutable = input.resolvedExecutables[role.id];
    if (rawExecutable === undefined) {
      throw new DevStandRunnerRefusal(
        'dev-stand-executable-unsafe',
        `no resolved executable path supplied for role "${role.id}"`,
      );
    }
    const resolvedExecutable = assertAbsolutePosixPath(
      rawExecutable,
      `resolved executable for role "${role.id}"`,
    );
    return renderRoleUnit({
      declaration: input.declaration,
      role,
      repoRoot,
      namesPlace: input.namesPlace ?? path.join(machineFolders().data, 'apps'),
      user,
      group,
      resolvedExecutable,
      roleUnitMap,
    });
  });

  return {
    id: input.declaration.id,
    repoRoot,
    user,
    group,
    slice: renderDevStandSlice(input.declaration.slice),
    units,
  };
}
