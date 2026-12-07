import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { isNextjsBinaryPath } from '../../../src/nextjs-runtime-policy.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import { ManagedBootProbeSchema } from '../contract/boot-probe.ts';
import { normalizePosixPath, RelativePathSchema } from '../contract/paths.ts';
import { isReleaseProbe } from '../contract/project-capability-guards.ts';
import {
  CanonicalProcessLogsSchema,
  ProcessRestartPolicySchema,
} from '../contract/release-process.ts';
import {
  type StopExitPolicy,
  StopExitPolicySchema,
} from '../contract/stop-exit-policy.ts';
import { StopTimeoutMsSchema } from '../contract/stop-timeout.ts';
import { createTelegramProbe } from '../probes/telegram.ts';
import {
  type ApplicationRole,
  ApplicationRoleResourceBudgetSchema,
  ApplicationRoleSchema,
  ExclusiveResourceSchema,
} from './application-role.ts';
import {
  ApplicationRoleScriptsSchema,
  CanonicalRuntimeStatePathSchema,
  portLikeRoleArguments,
} from './managed-application-role-components.ts';
import { ManagedApplicationResourceLimitsSchema } from './managed-application-universal-gates.ts';

const IdentifierSchema = z.string().regex(/^[a-z0-9-]+$/);
const EnvironmentNameSchema = z.string().regex(/^[A-Z][A-Z0-9_]*$/);
const ServiceUnitSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@:-]*\.service$/);
const PortSchema = z.number().int().min(1).max(65_535);
const HealthPathSchema = z
  .string()
  .startsWith('/')
  .refine((value) => !/[\s\r\n\0]/.test(value), 'healthPath must not contain whitespace');
const BootProbeTimeoutSchema = z.number().int().min(100).max(30_000);
const HttpUrlSchema = z.url().refine(
  (value) => {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  },
  { error: 'Expected an HTTP(S) URL' },
);
const RoleProbeListSchema = z.array(
  z.custom<ReleaseProbe>(isReleaseProbe, { error: 'role probe is invalid' }),
);

const DEFAULT_BOOT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_ROLE_SCRIPTS = {
  build: 'build',
  check: 'check',
  test: 'test',
};
const DEFAULT_SIGNAL_STOP_EXIT_POLICY: StopExitPolicy = {
  kind: 'signal-exit-code',
  codes: [130, 143],
};
const LOOPBACK_HOST = '127.0.0.1';

function normalizeRoleDir(dir: string): string {
  const normalized = normalizePosixPath(dir).replace(/\/+$/, '');
  return normalized === '' ? '.' : normalized;
}

function joinRolePath(dir: string, relativePath: string): string {
  const normalized = normalizeRoleDir(dir);
  return normalized === '.' ? relativePath : `${normalized}/${relativePath}`;
}

function defaultRoleInputs(dir: string): string[] {
  const normalized = normalizeRoleDir(dir);
  return normalized === '.'
    ? ['src/**', 'package.json', 'bun.lock']
    : [`${normalized}/**`, 'package.json', 'bun.lock'];
}

function loopbackHttpUrl(port: number, healthPath: string): string {
  return `http://${LOOPBACK_HOST}:${port}${healthPath}`;
}

const CommonRoleFields = {
  id: IdentifierSchema,
  dir: RelativePathSchema.default('.'),
  entrypoint: RelativePathSchema.optional(),
  outputs: z.array(RelativePathSchema).min(1).optional(),
  inputs: z.array(z.string().min(1)).min(1).optional(),
  packageRoot: RelativePathSchema.optional(),
  cwd: RelativePathSchema.optional(),
  scripts: ApplicationRoleScriptsSchema.optional(),
  interpreter: AbsolutePathSchema.optional(),
  interpreterArgs: z
    .array(z.string().refine((value) => !/[\0\r\n]/.test(value)))
    .max(256)
    .optional(),
  args: z.array(z.string()).optional(),
  environment: z.record(EnvironmentNameSchema, z.string()).optional(),
  statePathsEnv: z.record(EnvironmentNameSchema, AbsolutePathSchema).optional(),
  stopTimeoutMs: StopTimeoutMsSchema.optional(),
  restart: ProcessRestartPolicySchema.optional(),
  logs: CanonicalProcessLogsSchema.optional(),
  resourceLimits: ManagedApplicationResourceLimitsSchema.optional(),
  resourceBudget: ApplicationRoleResourceBudgetSchema.optional(),
  unit: ServiceUnitSchema.optional(),
  processName: z.string().min(1).optional(),
  runtimeStatePaths: z.array(CanonicalRuntimeStatePathSchema).optional(),
  dependsOn: z.array(IdentifierSchema).optional(),
  componentDependencies: z.array(IdentifierSchema).optional(),
  probes: RoleProbeListSchema.optional(),
  componentProbes: z.array(IdentifierSchema).optional(),
};

function commonRoleForwardFields(parsed: z.infer<z.ZodObject<typeof CommonRoleFields>>) {
  return {
    ...(parsed.interpreter !== undefined ? { interpreter: parsed.interpreter } : {}),
    ...(parsed.interpreterArgs !== undefined
      ? { interpreterArgs: [...parsed.interpreterArgs] }
      : {}),
    ...(parsed.environment !== undefined
      ? { environment: { ...parsed.environment } }
      : {}),
    ...(parsed.statePathsEnv !== undefined
      ? { statePathsEnv: { ...parsed.statePathsEnv } }
      : {}),
    ...(parsed.stopTimeoutMs !== undefined
      ? { stopTimeoutMs: parsed.stopTimeoutMs }
      : {}),
    ...(parsed.restart !== undefined ? { restart: { ...parsed.restart } } : {}),
    ...(parsed.logs !== undefined ? { logs: { ...parsed.logs } } : {}),
    ...(parsed.resourceLimits !== undefined
      ? { resourceLimits: parsed.resourceLimits }
      : {}),
    ...(parsed.resourceBudget !== undefined
      ? { resourceBudget: parsed.resourceBudget }
      : {}),
    ...(parsed.unit !== undefined ? { unit: parsed.unit } : {}),
    ...(parsed.processName !== undefined ? { processName: parsed.processName } : {}),
    ...(parsed.dependsOn !== undefined ? { dependsOn: [...parsed.dependsOn] } : {}),
    ...(parsed.componentDependencies !== undefined
      ? { componentDependencies: [...parsed.componentDependencies] }
      : {}),
    ...(parsed.componentProbes !== undefined
      ? { componentProbes: [...parsed.componentProbes] }
      : {}),
  };
}

export const BunApiRoleInputSchema = z
  .strictObject({
    ...CommonRoleFields,
    port: PortSchema,
    portEnvironmentName: EnvironmentNameSchema.default('PORT'),
    healthPath: HealthPathSchema.default('/health'),
    readinessTimeoutMs: BootProbeTimeoutSchema.default(DEFAULT_BOOT_PROBE_TIMEOUT_MS),
    mode: z.enum(['pm2', 'systemd']).optional(),
    exclusive: ExclusiveResourceSchema.optional(),
    exclusiveResource: ExclusiveResourceSchema.shape.resource.optional(),
    stopExitPolicy: StopExitPolicySchema.optional(),
  })
  .superRefine((value, context) => {
    const mode = value.mode ?? (value.unit !== undefined ? 'systemd' : 'pm2');
    if (value.exclusive !== undefined && value.exclusiveResource !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['exclusive'],
        message: `bunApiRole ${value.id} accepts exclusive or exclusiveResource, not both`,
      });
    }
    if (mode === 'systemd') {
      if (value.stopExitPolicy !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['stopExitPolicy'],
          message: `bunApiRole ${value.id} cannot declare stopExitPolicy under systemd`,
        });
      }
      if (value.exclusive?.stopExit !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['exclusive', 'stopExit'],
          message: `bunApiRole ${value.id} cannot declare exclusive.stopExit under systemd`,
        });
      }
      if (value.restart !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['restart'],
          message: `bunApiRole ${value.id} cannot declare restart under systemd`,
        });
      }
    }
    if (value.args !== undefined) {
      const carried = portLikeRoleArguments(value.args);
      if (carried.length > 0) {
        context.addIssue({
          code: 'custom',
          path: ['args'],
          message: `bunApiRole ${value.id} reads its port from ${value.portEnvironmentName} and cannot pass port arguments (${carried.join(', ')})`,
        });
      }
    }
  });
export type BunApiRoleInput = z.infer<typeof BunApiRoleInputSchema>;

/**
 * Compositional preset for a Bun API role with loopback HTTP `/health` readiness,
 * optional exclusive resource ownership (e.g. combined HTTP + Telegram polling),
 * selective per-role `inputs`/`outputs` (`<dir>/dist`) and package scripts.
 */
export function bunApiRole(
  input: z.input<typeof BunApiRoleInputSchema>,
): ApplicationRole {
  const parsed = BunApiRoleInputSchema.parse(input);
  const dir = normalizeRoleDir(parsed.dir);
  const mode = parsed.mode ?? (parsed.unit !== undefined ? 'systemd' : 'pm2');
  const exclusive =
    parsed.exclusive !== undefined
      ? mode === 'pm2'
        ? {
            resource: parsed.exclusive.resource,
            stopExit:
              parsed.exclusive.stopExit ??
              parsed.stopExitPolicy ??
              DEFAULT_SIGNAL_STOP_EXIT_POLICY,
          }
        : { resource: parsed.exclusive.resource }
      : parsed.exclusiveResource !== undefined
        ? mode === 'pm2'
          ? {
              resource: parsed.exclusiveResource,
              stopExit: parsed.stopExitPolicy ?? DEFAULT_SIGNAL_STOP_EXIT_POLICY,
            }
          : { resource: parsed.exclusiveResource }
        : undefined;
  return ApplicationRoleSchema.parse({
    id: parsed.id,
    entrypoint: parsed.entrypoint ?? joinRolePath(dir, 'dist/index.js'),
    portEnvironmentName: parsed.portEnvironmentName,
    readiness: {
      kind: 'http',
      url: loopbackHttpUrl(parsed.port, parsed.healthPath),
      timeoutMs: parsed.readinessTimeoutMs,
    },
    packageRoot: parsed.packageRoot ?? dir,
    cwd: parsed.cwd ?? dir,
    inputs: parsed.inputs ?? defaultRoleInputs(dir),
    outputs: parsed.outputs ?? [joinRolePath(dir, 'dist')],
    scripts: parsed.scripts ?? { ...DEFAULT_ROLE_SCRIPTS },
    ...commonRoleForwardFields(parsed),
    ...(parsed.args !== undefined ? { args: [...parsed.args] } : {}),
    ...(parsed.stopExitPolicy !== undefined
      ? { stopExitPolicy: parsed.stopExitPolicy }
      : {}),
    ...(exclusive !== undefined ? { exclusive } : {}),
    ...(parsed.runtimeStatePaths !== undefined
      ? { runtimeStatePaths: [...parsed.runtimeStatePaths] }
      : {}),
    ...(parsed.probes !== undefined ? { probes: [...parsed.probes] } : {}),
  });
}

export const NextAppRoleInputSchema = z
  .strictObject({
    ...CommonRoleFields,
    port: PortSchema,
    portEnvironmentName: EnvironmentNameSchema.default('PORT'),
    healthPath: HealthPathSchema.default('/api/health'),
    readinessTimeoutMs: BootProbeTimeoutSchema.default(DEFAULT_BOOT_PROBE_TIMEOUT_MS),
    mode: z.enum(['pm2', 'systemd']).optional(),
    /** Use Next.js `output: 'standalone'` (`<dir>/.next/standalone/server.js`) instead of `next start`. */
    standalone: z.boolean().optional(),
    stopExitPolicy: StopExitPolicySchema.optional(),
  })
  .superRefine((value, context) => {
    const mode = value.mode ?? (value.unit !== undefined ? 'systemd' : 'pm2');
    if (mode === 'systemd') {
      if (value.stopExitPolicy !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['stopExitPolicy'],
          message: `nextAppRole ${value.id} cannot declare stopExitPolicy under systemd`,
        });
      }
      if (value.restart !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['restart'],
          message: `nextAppRole ${value.id} cannot declare restart under systemd`,
        });
      }
    }
    if (value.args !== undefined) {
      const carried = portLikeRoleArguments(value.args);
      if (carried.length > 0) {
        context.addIssue({
          code: 'custom',
          path: ['args'],
          message: `nextAppRole ${value.id} reads its port from ${value.portEnvironmentName} and cannot pass port arguments (${carried.join(', ')})`,
        });
      }
    }
  });
export type NextAppRoleInput = z.infer<typeof NextAppRoleInputSchema>;

/**
 * Compositional preset for a Next.js SSR role.
 *
 * Defaults to standard `next start` (`<dir>/node_modules/.bin/next` with `args: ['start']` and
 * `outputs: ['<dir>/.next']`, suitable for `buildSite: 'node'`). Set `standalone: true` for
 * `output: 'standalone'` (`<dir>/.next/standalone/server.js`, required for producer-built
 * `portable-artifact` releases), or pass an explicit `entrypoint` (such as `node_modules/.bin/next`
 * for hoisted workspaces or a repository launcher script under `scripts/`).
 *
 * Defaults `runtimeStatePaths` to `[<dir>/.next/cache, <dir>/.next/server/route-cache]`. Passing
 * `runtimeStatePaths` explicitly replaces that default (for example to scope granular subpaths
 * like `.next/cache/images` alongside `buildCaches`); include `<dir>/.next/server/route-cache`
 * when overriding so Next.js route-cache writes stay outside sealed outputs.
 */
export function nextAppRole(
  input: z.input<typeof NextAppRoleInputSchema>,
): ApplicationRole {
  const parsed = NextAppRoleInputSchema.parse(input);
  const dir = normalizeRoleDir(parsed.dir);
  const mode = parsed.mode ?? (parsed.unit !== undefined ? 'systemd' : 'pm2');
  const standalone = parsed.standalone === true;
  const entrypoint =
    parsed.entrypoint ??
    (standalone
      ? joinRolePath(dir, '.next/standalone/server.js')
      : joinRolePath(dir, 'node_modules/.bin/next'));
  const normalizedEntrypoint =
    parsed.entrypoint === undefined ? undefined : normalizePosixPath(parsed.entrypoint);
  const args =
    parsed.args !== undefined
      ? [...parsed.args]
      : !standalone &&
          (normalizedEntrypoint === undefined || isNextjsBinaryPath(normalizedEntrypoint))
        ? ['start']
        : undefined;
  const runtimeStatePaths =
    parsed.runtimeStatePaths !== undefined
      ? [...new Set(parsed.runtimeStatePaths)]
      : [joinRolePath(dir, '.next/cache'), joinRolePath(dir, '.next/server/route-cache')];
  return ApplicationRoleSchema.parse({
    id: parsed.id,
    entrypoint,
    portEnvironmentName: parsed.portEnvironmentName,
    readiness: {
      kind: 'http',
      url: loopbackHttpUrl(parsed.port, parsed.healthPath),
      timeoutMs: parsed.readinessTimeoutMs,
    },
    packageRoot: parsed.packageRoot ?? dir,
    cwd: parsed.cwd ?? dir,
    inputs: parsed.inputs ?? defaultRoleInputs(dir),
    outputs: parsed.outputs ?? [joinRolePath(dir, '.next')],
    scripts: parsed.scripts ?? { ...DEFAULT_ROLE_SCRIPTS },
    runtimeStatePaths,
    ...commonRoleForwardFields(parsed),
    ...(args !== undefined ? { args } : {}),
    ...(mode === 'pm2'
      ? { stopExitPolicy: parsed.stopExitPolicy ?? DEFAULT_SIGNAL_STOP_EXIT_POLICY }
      : {}),
    ...(parsed.probes !== undefined ? { probes: [...parsed.probes] } : {}),
  });
}

export const TelegramBotRoleInputSchema = z
  .strictObject({
    ...CommonRoleFields,
    tokenEnv: EnvironmentNameSchema,
    apiRoot: HttpUrlSchema.optional(),
    apiRootEnv: EnvironmentNameSchema.optional(),
    probeRequirement: z.enum(['required', 'optional']).default('required'),
    mode: z.enum(['pm2', 'systemd']).optional(),
    exclusiveResource: ExclusiveResourceSchema.shape.resource.optional(),
    stopExitPolicy: StopExitPolicySchema.optional(),
    readiness: ManagedBootProbeSchema.optional(),
  })
  .superRefine((value, context) => {
    if (value.apiRoot !== undefined && value.apiRootEnv !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['apiRoot'],
        message: 'telegramBotRole accepts apiRoot or apiRootEnv, not both',
      });
    }
    if (value.apiRoot === undefined && value.apiRootEnv === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['apiRoot'],
        message: 'telegramBotRole requires explicit apiRoot or apiRootEnv',
      });
    }
    const mode = value.mode ?? (value.unit !== undefined ? 'systemd' : 'pm2');
    if (mode === 'systemd') {
      if (value.stopExitPolicy !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['stopExitPolicy'],
          message: `telegramBotRole ${value.id} cannot declare stopExitPolicy under systemd`,
        });
      }
      if (value.restart !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['restart'],
          message: `telegramBotRole ${value.id} cannot declare restart under systemd`,
        });
      }
    }
  });
export type TelegramBotRoleInput = z.infer<typeof TelegramBotRoleInputSchema>;

/**
 * Compositional preset for a Telegram polling bot role.
 *
 * Requires an explicit `apiRoot` or `apiRootEnv` (never defaults to a public endpoint),
 * wires `createTelegramProbe` into the role's probes, sets exclusive polling ownership
 * (with `[130, 143]` stop exit under PM2 and without `stopExit` under systemd), and
 * leaves `readiness` unset unless the application configures `stateExporter`.
 */
export function telegramBotRole(
  input: z.input<typeof TelegramBotRoleInputSchema>,
): ApplicationRole {
  const parsed = TelegramBotRoleInputSchema.parse(input);
  const dir = normalizeRoleDir(parsed.dir);
  const mode = parsed.mode ?? (parsed.unit !== undefined ? 'systemd' : 'pm2');
  const resource = parsed.exclusiveResource ?? `telegram-polling:${parsed.id}`;
  const telegramProbe = createTelegramProbe({
    id: parsed.readiness ? `${parsed.id}-telegram` : `${parsed.id}-readiness`,
    tokenEnv: parsed.tokenEnv,
    ...(parsed.apiRoot !== undefined ? { apiRoot: parsed.apiRoot } : {}),
    ...(parsed.apiRootEnv !== undefined ? { apiRootEnv: parsed.apiRootEnv } : {}),
    phase: 'post-activation',
    requirement: parsed.probeRequirement,
  });
  return ApplicationRoleSchema.parse({
    id: parsed.id,
    entrypoint: parsed.entrypoint ?? joinRolePath(dir, 'dist/index.js'),
    packageRoot: parsed.packageRoot ?? dir,
    cwd: parsed.cwd ?? dir,
    inputs: parsed.inputs ?? defaultRoleInputs(dir),
    outputs: parsed.outputs ?? [joinRolePath(dir, 'dist')],
    scripts: parsed.scripts ?? { ...DEFAULT_ROLE_SCRIPTS },
    exclusive:
      mode === 'pm2'
        ? {
            resource,
            stopExit: parsed.stopExitPolicy ?? DEFAULT_SIGNAL_STOP_EXIT_POLICY,
          }
        : { resource },
    probes: [telegramProbe, ...(parsed.probes ?? [])],
    ...commonRoleForwardFields(parsed),
    ...(parsed.args !== undefined ? { args: [...parsed.args] } : {}),
    ...(parsed.readiness !== undefined ? { readiness: parsed.readiness } : {}),
    ...(parsed.runtimeStatePaths !== undefined
      ? { runtimeStatePaths: [...parsed.runtimeStatePaths] }
      : {}),
  });
}
