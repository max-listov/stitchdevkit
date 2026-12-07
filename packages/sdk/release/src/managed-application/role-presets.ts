import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import { ManagedBootProbeSchema } from '../contract/boot-probe.ts';
import { normalizePosixPath, RelativePathSchema } from '../contract/paths.ts';
import { isReleaseProbe } from '../contract/project-capability-guards.ts';
import {
  type StopExitPolicy,
  StopExitPolicySchema,
} from '../contract/stop-exit-policy.ts';
import { createTelegramProbe } from '../probes/telegram.ts';
import { type ApplicationRole, ApplicationRoleSchema } from './application-role.ts';
import {
  ApplicationRoleScriptsSchema,
  CanonicalRuntimeStatePathSchema,
  portLikeRoleArguments,
} from './managed-application-role-components.ts';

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
const RoleResourceBudgetSchema = z.strictObject({
  memoryMb: z.number().int().positive(),
  cpuPercent: z.number().positive().max(100),
});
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
  interpreterArgs: z.array(z.string()).max(256).optional(),
  args: z.array(z.string()).optional(),
  environment: z.record(EnvironmentNameSchema, z.string()).optional(),
  resourceBudget: RoleResourceBudgetSchema.optional(),
  unit: ServiceUnitSchema.optional(),
  processName: z.string().min(1).optional(),
  runtimeStatePaths: z.array(CanonicalRuntimeStatePathSchema).optional(),
  dependsOn: z.array(IdentifierSchema).optional(),
  componentDependencies: z.array(IdentifierSchema).optional(),
  probes: RoleProbeListSchema.optional(),
};

export const BunApiRoleInputSchema = z
  .strictObject({
    ...CommonRoleFields,
    port: PortSchema,
    portEnvironmentName: EnvironmentNameSchema.default('PORT'),
    healthPath: HealthPathSchema.default('/health'),
    readinessTimeoutMs: BootProbeTimeoutSchema.default(DEFAULT_BOOT_PROBE_TIMEOUT_MS),
    stopExitPolicy: StopExitPolicySchema.optional(),
  })
  .superRefine((value, context) => {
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
 * selective per-role `inputs`/`outputs` (`<dir>/dist`) and package scripts.
 */
export function bunApiRole(
  input: z.input<typeof BunApiRoleInputSchema>,
): ApplicationRole {
  const parsed = BunApiRoleInputSchema.parse(input);
  const dir = normalizeRoleDir(parsed.dir);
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
    ...(parsed.interpreter !== undefined ? { interpreter: parsed.interpreter } : {}),
    ...(parsed.interpreterArgs !== undefined
      ? { interpreterArgs: [...parsed.interpreterArgs] }
      : {}),
    ...(parsed.args !== undefined ? { args: [...parsed.args] } : {}),
    ...(parsed.environment !== undefined
      ? { environment: { ...parsed.environment } }
      : {}),
    ...(parsed.stopExitPolicy !== undefined
      ? { stopExitPolicy: parsed.stopExitPolicy }
      : {}),
    ...(parsed.resourceBudget !== undefined
      ? { resourceBudget: parsed.resourceBudget }
      : {}),
    ...(parsed.unit !== undefined ? { unit: parsed.unit } : {}),
    ...(parsed.processName !== undefined ? { processName: parsed.processName } : {}),
    ...(parsed.runtimeStatePaths !== undefined
      ? { runtimeStatePaths: [...parsed.runtimeStatePaths] }
      : {}),
    ...(parsed.dependsOn !== undefined ? { dependsOn: [...parsed.dependsOn] } : {}),
    ...(parsed.componentDependencies !== undefined
      ? { componentDependencies: [...parsed.componentDependencies] }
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
    stopExitPolicy: StopExitPolicySchema.optional(),
  })
  .superRefine((value, context) => {
    const mode = value.mode ?? (value.unit !== undefined ? 'systemd' : 'pm2');
    if (mode === 'systemd' && value.stopExitPolicy !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['stopExitPolicy'],
        message: `nextAppRole ${value.id} cannot declare stopExitPolicy under systemd`,
      });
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
 * Compositional preset for a Next.js SSR role with `.next/cache` and
 * `.next/server/route-cache` runtime state symlinks, selective `.next` outputs,
 * loopback HTTP health probe and PM2 signal-exit policy `[130, 143]` (omitted under systemd).
 */
export function nextAppRole(
  input: z.input<typeof NextAppRoleInputSchema>,
): ApplicationRole {
  const parsed = NextAppRoleInputSchema.parse(input);
  const dir = normalizeRoleDir(parsed.dir);
  const mode = parsed.mode ?? (parsed.unit !== undefined ? 'systemd' : 'pm2');
  const runtimeStatePaths = [
    ...new Set([
      joinRolePath(dir, '.next/cache'),
      joinRolePath(dir, '.next/server/route-cache'),
      ...(parsed.runtimeStatePaths ?? []),
    ]),
  ];
  return ApplicationRoleSchema.parse({
    id: parsed.id,
    entrypoint: parsed.entrypoint ?? joinRolePath(dir, '.next/standalone/server.js'),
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
    ...(mode === 'pm2'
      ? { stopExitPolicy: parsed.stopExitPolicy ?? DEFAULT_SIGNAL_STOP_EXIT_POLICY }
      : {}),
    ...(parsed.interpreter !== undefined ? { interpreter: parsed.interpreter } : {}),
    ...(parsed.interpreterArgs !== undefined
      ? { interpreterArgs: [...parsed.interpreterArgs] }
      : {}),
    ...(parsed.args !== undefined ? { args: [...parsed.args] } : {}),
    ...(parsed.environment !== undefined
      ? { environment: { ...parsed.environment } }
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
    exclusiveResource: z
      .string()
      .regex(/^[a-z0-9][a-z0-9:._-]{0,63}$/)
      .optional(),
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
    if (mode === 'systemd' && value.stopExitPolicy !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['stopExitPolicy'],
        message: `telegramBotRole ${value.id} cannot declare stopExitPolicy under systemd`,
      });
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
    ...(parsed.readiness !== undefined ? { readiness: parsed.readiness } : {}),
    ...(parsed.interpreter !== undefined ? { interpreter: parsed.interpreter } : {}),
    ...(parsed.interpreterArgs !== undefined
      ? { interpreterArgs: [...parsed.interpreterArgs] }
      : {}),
    ...(parsed.args !== undefined ? { args: [...parsed.args] } : {}),
    ...(parsed.environment !== undefined
      ? { environment: { ...parsed.environment } }
      : {}),
    ...(parsed.resourceBudget !== undefined
      ? { resourceBudget: parsed.resourceBudget }
      : {}),
    ...(parsed.unit !== undefined ? { unit: parsed.unit } : {}),
    ...(parsed.processName !== undefined ? { processName: parsed.processName } : {}),
    ...(parsed.runtimeStatePaths !== undefined
      ? { runtimeStatePaths: [...parsed.runtimeStatePaths] }
      : {}),
    ...(parsed.dependsOn !== undefined ? { dependsOn: [...parsed.dependsOn] } : {}),
    ...(parsed.componentDependencies !== undefined
      ? { componentDependencies: [...parsed.componentDependencies] }
      : {}),
  });
}
