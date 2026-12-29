import path from 'node:path';
import { z } from 'zod';
import { HttpProbeHeadersSchema } from '../contract/boot-probe.ts';
import { applicationBundleOf } from '../contract/macos-application.ts';
import { isReservedInfrastructureName } from '../contract/reserved-names.ts';
import {
  SystemdHandshakeSchema,
  SystemdRestartBackoffSchema,
} from '../contract/systemd-policy.ts';
import {
  ProcessStopOrderError,
  processStopWaves,
} from '../process/process-stop-order.ts';
import { DevStandLifecycleShape } from './lifecycle-contract.ts';
import {
  platformAndProfileIssues,
  validateExplicitRoleUnitSyntax,
} from './platform-profiles.ts';
import {
  DevStandBootPolicySchema,
  DevStandDeploymentEnvironmentSchema,
  DevStandPlatformsListSchema,
  DevStandProcessNameSchema,
  DevStandProcessTypeSchema,
  DevStandProfilesListSchema,
  LoopbackReadinessUrlSchema,
} from './platform-schemas.ts';
import { DevStandReloadSchema, reloadIssues } from './reload-contract.ts';
import {
  DevStandDependencySchema,
  DevStandJobSchema,
  dependencyIssues,
  dependencyRoleIds,
} from './role-dependencies.ts';
import {
  DevStandScheduledRunSchema,
  scheduledDevStandRoleIssues,
} from './scheduled-role.ts';

const DEFAULT_DEV_STAND_SLICE = 'dev-stands.slice';

const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SLICE_UNIT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}\.slice$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BARE_EXECUTABLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const GLOB_METACHAR_PATTERN = /[*?[\]]/;

const BUILT_IN_SLICES: ReadonlySet<string> = new Set([
  'system.slice',
  'user.slice',
  'machine.slice',
  'root.slice',
]);

const FORBIDDEN_SHELL_EXECUTABLES: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'fish',
  'ksh',
  'csh',
  'tcsh',
  'ash',
  'env',
]);

/** Schema of typed refusal codes produced by the DEV stand declaration, reconciler, and CLI. */
export const DevStandRefusalCodeSchema = z.enum([
  'dev-stand-declaration-missing',
  'dev-stand-declaration-invalid',
  'dev-stand-devkit-mismatch',
  'dev-stand-linux-required',
  'dev-stand-root-required',
  'dev-stand-root-user-refused',
  'dev-stand-identity-invalid',
  'dev-stand-ownership-refused',
  'dev-stand-unit-shadows-host-unit',
  'dev-stand-env-file-unsafe',
  'dev-stand-executable-unsafe',
  'dev-stand-policy-refused',
  'dev-stand-unknown-role',
  'dev-stand-unknown-profile',
  'dev-stand-no-roles-for-platform',
  'dev-stand-paused-by-run',
  'dev-stand-dependency-refused',
  'dev-stand-readiness-failed',
  'dev-stand-job-failed',
  'dev-stand-page-failed',
  'dev-stand-port-taken',
  'dev-stand-command-failed',
  'dev-stand-args-invalid',
  'dev-stand-logs-output-budget-exceeded',
]);

/** Typed refusal codes produced by the DEV stand declaration, reconciler, and CLI. */
export type DevStandRefusalCode = z.infer<typeof DevStandRefusalCodeSchema>;

/** Structured failure thrown when a DEV stand operation refuses fail-closed. */
export class DevStandRunnerRefusal extends Error {
  constructor(
    readonly code: DevStandRefusalCode,
    message: string,
    options?: { cause?: unknown; preserveMessage?: boolean },
  ) {
    super(options?.preserveMessage ? message : `${code}: ${message}`, options);
    this.name = 'DevStandRunnerRefusal';
  }
}

/** Whether the basename of `executablePath` names a forbidden shell interpreter or `env`. */
export function isForbiddenShellExecutable(executablePath: string): boolean {
  const base = path.posix.basename(executablePath).toLowerCase();
  return FORBIDDEN_SHELL_EXECUTABLES.has(base);
}

function hasControlOrTrailingBackslash(value: string): boolean {
  return /[\0\r\n]/.test(value) || value.endsWith('\\');
}

function validateCanonicalRelativePath(
  value: string,
  options: { allowDot: boolean; forbidGlobs: boolean },
): string | null {
  if (value.length === 0) return 'must not be empty';
  if (hasControlOrTrailingBackslash(value)) {
    return 'must be single-line without NUL bytes or trailing backslash';
  }
  if (value.includes('\\')) return 'must use POSIX forward slashes without backslashes';
  if (value.startsWith('/')) return 'must be a relative path inside the repository';
  if (options.forbidGlobs && GLOB_METACHAR_PATTERN.test(value)) {
    return 'must not contain glob metacharacters (*, ?, [, ])';
  }
  if (value === '.') {
    return options.allowDot ? null : 'must point to a file inside the repository';
  }
  if (value.endsWith('/')) return 'must not have a trailing slash';
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment.length === 0) return 'must not contain empty path segments';
    if (segment === '.' || segment === '..') {
      return 'must be a canonical path without "." or ".." segments';
    }
  }
  if (path.posix.normalize(value) !== value) {
    return 'must be a canonical relative POSIX path';
  }
  return null;
}

function validateExecutable(value: string): string | null {
  if (value.length === 0) return 'executable must not be empty';
  if (hasControlOrTrailingBackslash(value)) {
    return 'executable must be single-line without NUL bytes or trailing backslash';
  }
  if (value.includes('\\')) return 'executable must not contain backslashes';
  if (/\s/.test(value) && applicationBundleOf(value) === null) {
    return 'executable must not contain whitespace; pass arguments in command.args';
  }
  if (isForbiddenShellExecutable(value)) {
    return `shell launcher "${path.posix.basename(value)}" is not permitted; invoke the runtime directly`;
  }
  if (!value.includes('/')) {
    return BARE_EXECUTABLE_PATTERN.test(value)
      ? null
      : 'bare executable name must contain only [A-Za-z0-9._+-]';
  }
  if (value.startsWith('./')) {
    const inner = value.slice(2);
    const problem = validateCanonicalRelativePath(inner, {
      allowDot: false,
      forbidGlobs: false,
    });
    return problem ? `relative executable ${problem}` : null;
  }
  if (value.startsWith('/')) {
    if (value.length === 1 || value.endsWith('/')) {
      return 'absolute executable must name a file path';
    }
    const segments = value.slice(1).split('/');
    for (const segment of segments) {
      if (segment.length === 0 || segment === '.' || segment === '..') {
        return 'absolute executable must be canonical without empty, ".", or ".." segments';
      }
    }
    return null;
  }
  return 'executable must be a bare runtime name, a "./..." repo-relative path, or an absolute path';
}

const SingleLineSafeStringSchema = z
  .string()
  .refine(
    (value) => !hasControlOrTrailingBackslash(value),
    'must be single-line without NUL bytes or trailing backslash',
  );

const EnvFilePathSchema = z
  .string()
  .max(512)
  .superRefine((value, ctx) => {
    const problem = validateCanonicalRelativePath(value, {
      allowDot: false,
      forbidGlobs: true,
    });
    if (problem !== null) {
      ctx.addIssue({ code: 'custom', message: `envFile ${problem}` });
    }
  });

const RelativeCwdSchema = z
  .string()
  .max(512)
  .superRefine((value, ctx) => {
    const problem = validateCanonicalRelativePath(value, {
      allowDot: true,
      forbidGlobs: false,
    });
    if (problem !== null) {
      ctx.addIssue({ code: 'custom', message: `cwd ${problem}` });
    }
  });

const SlugSchema = z
  .string()
  .regex(SLUG_PATTERN, 'must be a lowercase slug matching /^[a-z0-9][a-z0-9._-]{0,63}$/');

const ExplicitRoleUnitSchema = z.string().superRefine((value, ctx) => {
  const problem = validateExplicitRoleUnitSyntax(value);
  if (problem !== null) {
    ctx.addIssue({ code: 'custom', message: problem });
  }
});

const DevStandSliceSchema = z.string().superRefine((value, ctx) => {
  if (!SLICE_UNIT_PATTERN.test(value) || value.includes('..')) {
    ctx.addIssue({
      code: 'custom',
      message:
        'slice must be a lowercase systemd .slice name matching /^[a-z0-9][a-z0-9._-]*\\.slice$/',
    });
    return;
  }
  if (BUILT_IN_SLICES.has(value)) {
    ctx.addIssue({
      code: 'custom',
      message: `built-in systemd slice "${value}" is not permitted for DEV stands`,
    });
    return;
  }
  if (isReservedInfrastructureName(value)) {
    ctx.addIssue({
      code: 'custom',
      message: `slice "${value}" uses a reserved infrastructure prefix`,
    });
  }
});

/** Direct runtime command executed by a DEV stand role (shell wrappers refused). */
export const DevStandCommandSchema = z.strictObject({
  executable: z
    .string()
    .min(1)
    .max(512)
    .superRefine((value, ctx) => {
      const problem = validateExecutable(value);
      if (problem !== null) ctx.addIssue({ code: 'custom', message: problem });
    }),
  args: z.array(SingleLineSafeStringSchema).max(64).default([]),
});
export type DevStandCommand = z.infer<typeof DevStandCommandSchema>;

/** Policy entry put into the node's `pause-stands` or `keep-stands` for a DEV stand role. */
export const DevStandMemoryPauseSchema = z.strictObject({
  mode: z.enum(['pausable', 'keep']),
  reason: z
    .string()
    .trim()
    .min(1, 'memoryPause.reason must be non-empty')
    .max(256)
    .refine((value) => !/[\0\r\n]/.test(value), 'memoryPause.reason must be single-line'),
});
export type DevStandMemoryPause = z.infer<typeof DevStandMemoryPauseSchema>;

/** Optional loopback HTTP readiness check waited on after starting a DEV stand role. */
export const DevStandReadinessSchema = z.strictObject({
  kind: z.literal('http'),
  url: LoopbackReadinessUrlSchema,
  timeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
  headers: HttpProbeHeadersSchema.optional(),
});
export type DevStandReadiness = z.infer<typeof DevStandReadinessSchema>;

/** One process role within a repository-declared DEV stand. */
export const DevStandRoleSchema = z
  .strictObject({
    id: SlugSchema,
    unit: ExplicitRoleUnitSchema.optional(),
    /** Host platforms this role runs on; absent means both Linux and macOS. */
    platforms: DevStandPlatformsListSchema.optional(),
    /** Optional profile names (`devkit dev <cmd> --profile <name>`); absent means shared on matching OS. */
    profiles: DevStandProfilesListSchema.optional(),
    /** Optional macOS `launchd` `ProcessType`; refused on linux-only roles. */
    processType: DevStandProcessTypeSchema.optional(),
    /** The name `ps`, `top` and Activity Monitor show for the role, when its unit is too long to be one: Linux keeps 15 characters. */
    processName: DevStandProcessNameSchema.optional(),
    /** Whether the role starts automatically at host boot / login (`auto`) or only on explicit `up` (`manual`). */
    boot: DevStandBootPolicySchema.default('auto'),
    cwd: RelativeCwdSchema.default('.'),
    envFile: EnvFilePathSchema.optional(),
    command: DevStandCommandSchema,
    environment: z
      .record(
        z
          .string()
          .regex(
            ENV_KEY_PATTERN,
            'environment variable names must match /^[A-Za-z_][A-Za-z0-9_]*$/',
          ),
        SingleLineSafeStringSchema,
      )
      .optional(),
    memoryMb: z.number().int().min(64).max(65_536).optional(),
    stopTimeoutMs: z.number().int().min(1_000).max(600_000).default(15_000),
    /** Absent means `on-failure` after 2 s; a scheduled role declares neither. */
    restart: z.enum(['on-failure', 'always', 'no']).optional(),
    restartSec: z.number().int().min(1).max(60).optional(),
    /** How restarts slow down; absent means the default backoff a release unit has too. */
    restartBackoff: SystemdRestartBackoffSchema.optional(),
    /** The role's process reports its own readiness (`Type=notify`), as a release role can. */
    handshake: SystemdHandshakeSchema.optional(),
    dependsOn: z.array(DevStandDependencySchema).max(32).optional(),
    memoryPause: DevStandMemoryPauseSchema.optional(),
    readiness: DevStandReadinessSchema.optional(),
    /** The role goes on answering while its code is edited (`reload-supervisor.ts`). */
    reload: DevStandReloadSchema.optional(),
    /** The role runs to its end when the stand comes up, as a migration does (`role-dependencies.ts`). */
    job: DevStandJobSchema.optional(),
    /** The role runs on a schedule instead of running continuously (`scheduled-role.ts`). */
    schedule: DevStandScheduledRunSchema.optional(),
  })
  .refine(
    (role) =>
      role.restartBackoff === undefined ||
      role.restartBackoff.maxDelayMs >=
        (role.restartSec ?? DEFAULT_DEV_STAND_RESTART_SEC) * 1_000,
    {
      error:
        'restartBackoff.maxDelayMs is shorter than restartSec: the delay would shrink instead of grow',
      path: ['restartBackoff', 'maxDelayMs'],
    },
  );
export type DevStandRole = z.infer<typeof DevStandRoleSchema>;

/** The delay before a continuous role's process is started again, when the role names none. */
export const DEFAULT_DEV_STAND_RESTART_SEC = 2;

/** Resolve the systemd `.service` unit name for a role within a stand. */
export function resolveDevStandRoleUnit(
  standId: string,
  role: Pick<DevStandRole, 'id' | 'unit'>,
): string {
  return role.unit ?? `${standId}-${role.id}-dev.service`;
}

/** Strict repository-side declaration of a multi-role DEV stand managed over systemd. */
export const DevStandDeclarationSchema = z
  .strictObject({
    id: SlugSchema.refine(
      (value) => !isReservedInfrastructureName(value),
      'stand id uses a reserved infrastructure prefix',
    ).refine((value) => !value.includes('..'), 'stand id must not contain ".."'),
    slice: DevStandSliceSchema.default(DEFAULT_DEV_STAND_SLICE),
    /** Deployment environment recorded in ownership markers and `HostAppRow` identity. */
    deploymentEnvironment: DevStandDeploymentEnvironmentSchema.default('development'),
    envFile: EnvFilePathSchema.optional(),
    ...DevStandLifecycleShape,
    roles: z.array(DevStandRoleSchema).min(1).max(32),
  })
  .superRefine((declaration, ctx) => {
    const seenRoleIds = new Set<string>();
    const seenUnits = new Set<string>();
    for (const [index, role] of declaration.roles.entries()) {
      if (seenRoleIds.has(role.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['roles', index, 'id'],
          message: `duplicate role id "${role.id}"`,
        });
      } else {
        seenRoleIds.add(role.id);
      }

      const unit = resolveDevStandRoleUnit(declaration.id, role);
      const unitCheck = ExplicitRoleUnitSchema.safeParse(unit);
      if (!unitCheck.success) {
        ctx.addIssue({
          code: 'custom',
          path: ['roles', index, 'unit'],
          message: unitCheck.error.issues.map((issue) => issue.message).join('; '),
        });
      } else if (seenUnits.has(unit)) {
        ctx.addIssue({
          code: 'custom',
          path: ['roles', index, 'unit'],
          message: `duplicate resolved unit "${unit}"`,
        });
      } else {
        seenUnits.add(unit);
      }

      const seenDeps = new Set<string>();
      for (const [depIndex, dep] of dependencyRoleIds(role).entries()) {
        if (dep === role.id) {
          ctx.addIssue({
            code: 'custom',
            path: ['roles', index, 'dependsOn', depIndex],
            message: `role "${role.id}" cannot depend on itself`,
          });
        } else if (seenDeps.has(dep)) {
          ctx.addIssue({
            code: 'custom',
            path: ['roles', index, 'dependsOn', depIndex],
            message: `duplicate dependency "${dep}" on role "${role.id}"`,
          });
        } else {
          seenDeps.add(dep);
        }
      }
    }

    for (const issue of [
      ...platformAndProfileIssues(declaration.id, declaration.roles),
      ...scheduledDevStandRoleIssues(declaration.roles),
      ...dependencyIssues(declaration.roles),
      ...reloadIssues(declaration.roles),
    ])
      ctx.addIssue({ code: 'custom', ...issue });

    if (seenRoleIds.size !== declaration.roles.length) return;
    try {
      processStopWaves(
        declaration.roles.map((role) => ({
          name: role.id,
          dependsOn: dependencyRoleIds(role),
        })),
        new Set(declaration.roles.map((role) => role.id)),
      );
    } catch (error) {
      if (error instanceof ProcessStopOrderError) {
        ctx.addIssue({
          code: 'custom',
          path: ['roles'],
          message: `${error.code}: ${error.processes.join(' -> ')}`,
        });
        return;
      }
      throw error;
    }
  });

export type DevStandDeclaration = z.infer<typeof DevStandDeclarationSchema>;
export type DevStandDeclarationInput = z.input<typeof DevStandDeclarationSchema>;

/** Format Zod validation issues into one readable diagnostic line. */
export function formatDevStandZodIssues(error: {
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>;
}): string {
  return error.issues
    .map((issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

/** Validate and normalize a repository DEV stand declaration (`devkit.dev.ts`). */
export function defineDevStand(input: DevStandDeclarationInput): DevStandDeclaration {
  const parsed = DevStandDeclarationSchema.safeParse(input);
  if (!parsed.success) {
    throw new DevStandRunnerRefusal(
      'dev-stand-declaration-invalid',
      formatDevStandZodIssues(parsed.error),
      { cause: parsed.error },
    );
  }
  return parsed.data;
}
