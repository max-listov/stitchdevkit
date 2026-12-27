import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { isNextjsBinaryPath } from '../../../src/nextjs-runtime-policy.ts';
import { normalizePosixPath } from '../../../src/posix-path.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import {
  DeclaredBootProbeSchema,
  HttpProbeHeadersSchema,
} from '../contract/boot-probe.ts';
import {
  CanonicalRelativePosixPathSchema,
  RelativePathSchema,
} from '../contract/paths.ts';
import {
  EnvironmentNameSchema,
  KebabIdentifierSchema,
  ServiceUnitSchema,
} from '../contract/primitives.ts';
import { isReleaseProbe } from '../contract/project-capability-guards.ts';
import { CanonicalProcessLogsSchema } from '../contract/release-process.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import { RuntimeResourceBudgetSchema } from '../contract/runtime-manifest.ts';
import { SingleInstanceSchema } from '../contract/single-instance.ts';
import { StatePathSchema } from '../contract/state-path.ts';
import { StopTimeoutMsSchema } from '../contract/stop-timeout.ts';
import { SuccessExitCodesSchema } from '../contract/success-exit-codes.ts';
import { createTelegramProbe } from '../probes/telegram.ts';
import {
  type ApplicationRole,
  ApplicationRoleSchema,
  ExclusiveResourceSchema,
} from './application-role.ts';
import {
  ApplicationRoleScriptsSchema,
  portLikeRoleArguments,
} from './managed-application-role-components.ts';
import { ManagedApplicationResourceLimitsSchema } from './managed-application-universal-gates.ts';

const HealthPathSchema = z
  .string()
  .startsWith('/')
  .refine((value) => !/[\s\r\n\0]/.test(value), 'healthPath must not contain whitespace');
const HealthJsonSchema = z.record(
  z.string().min(1),
  z.union([z.string(), z.number(), z.boolean(), z.null()]),
);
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
/**
 * How a Next.js server ends a stop it was asked for: `startServer`
 * (`next/dist/server/lib/start-server.js`, which both `next start` and a standalone `server.js`
 * run) handles `SIGINT` and `SIGTERM` itself and, once its cleanup is done, exits with
 * `128 + signal` — 130 and 143, read in Next.js 16.5.
 */
const NEXT_SERVER_STOP_EXIT_CODES = [130, 143];
const DEFAULT_ROLE_SCRIPTS = {
  build: 'build',
  check: 'check',
  test: 'test',
};

function normalizeRoleDir(dir: string): string {
  const normalized = normalizePosixPath(dir).replace(/\/+$/, '');
  return normalized === '' ? '.' : normalized;
}

function joinRolePath(dir: string, relativePath: string): string {
  const normalized = normalizeRoleDir(dir);
  return normalized === '.' ? relativePath : `${normalized}/${relativePath}`;
}

/**
 * The static directory a Next.js role keeps from its previous build, when its outputs hold it and
 * none of it is runtime state; otherwise none, because a default must not refuse a declaration
 * that places its build elsewhere.
 */
function servedStaticAssets(
  directory: string,
  outputs: readonly string[],
  runtimeStatePaths: readonly string[],
): string[] {
  const overlaps = (left: string, right: string) =>
    left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
  const inOutput = outputs.some((output) =>
    directory.startsWith(`${normalizeRoleDir(output)}/`),
  );
  return inOutput && !runtimeStatePaths.some((entry) => overlaps(entry, directory))
    ? [directory]
    : [];
}

function defaultRoleInputs(dir: string): string[] {
  const normalized = normalizeRoleDir(dir);
  return normalized === '.'
    ? ['src/**', 'package.json', 'bun.lock']
    : [`${normalized}/**`, 'package.json', 'bun.lock'];
}

/**
 * A preset that still names a port is refused, and told that deleting it moves nothing.
 *
 * The port a running role answers on is kept: the first release adopts it from the passport site
 * that names it (`port` beside the site's `target`) or from the route the node holds, and the node
 * keeps that reservation across releases.
 */
function refuseDeclaredPort(input: object, preset: string): void {
  if (!Object.hasOwn(input, 'port')) return;
  const port = Reflect.get(input, 'port');
  throw new ReleaseRefusal(
    'role-port-issued-by-node',
    `${preset} names port ${String(port)}, and a role's port is issued by the node it runs on, in the variable the role reads (portEnvironmentName, PORT by default). Delete port from ${preset}({ ... }); the port the role is served on today is kept: the first release adopts it from the passport site whose target is this role (its port) or from the node's route, and keeps it across releases. Readiness is the role's healthPath on that port`,
  );
}

const CommonRoleFields = {
  id: KebabIdentifierSchema,
  dir: RelativePathSchema.default('.'),
  entrypoint: RelativePathSchema.optional(),
  outputs: z.array(RelativePathSchema).min(1).optional(),
  inputs: z.array(z.string().min(1)).min(1).optional(),
  packageRoot: RelativePathSchema.optional(),
  cwd: RelativePathSchema.optional(),
  scripts: ApplicationRoleScriptsSchema.optional(),
  interpreter: AbsolutePathSchema.optional(),
  launcherArgs: z.array(z.string().min(1)).max(32).optional(),
  args: z.array(z.string()).optional(),
  environment: z.record(EnvironmentNameSchema, z.string()).optional(),
  statePathsEnv: z.record(EnvironmentNameSchema, StatePathSchema).optional(),
  stopTimeoutMs: StopTimeoutMsSchema.optional(),
  successExitCodes: SuccessExitCodesSchema.optional(),
  logs: CanonicalProcessLogsSchema.optional(),
  resourceLimits: ManagedApplicationResourceLimitsSchema.optional(),
  resourceBudget: RuntimeResourceBudgetSchema.optional(),
  unit: ServiceUnitSchema.optional(),
  runtimeStatePaths: z.array(CanonicalRelativePosixPathSchema).optional(),
  dependsOn: z.array(KebabIdentifierSchema).optional(),
  componentDependencies: z.array(KebabIdentifierSchema).optional(),
  probes: RoleProbeListSchema.optional(),
  componentProbes: z.array(KebabIdentifierSchema).optional(),
  singleInstance: SingleInstanceSchema.optional(),
};

function commonRoleForwardFields(parsed: z.infer<z.ZodObject<typeof CommonRoleFields>>) {
  return {
    ...(parsed.interpreter !== undefined ? { interpreter: parsed.interpreter } : {}),
    ...(parsed.launcherArgs !== undefined
      ? { launcherArgs: [...parsed.launcherArgs] }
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
    ...(parsed.successExitCodes !== undefined
      ? { successExitCodes: [...parsed.successExitCodes] }
      : {}),
    ...(parsed.logs !== undefined ? { logs: { ...parsed.logs } } : {}),
    ...(parsed.resourceLimits !== undefined
      ? { resourceLimits: parsed.resourceLimits }
      : {}),
    ...(parsed.resourceBudget !== undefined
      ? { resourceBudget: parsed.resourceBudget }
      : {}),
    ...(parsed.unit !== undefined ? { unit: parsed.unit } : {}),
    ...(parsed.dependsOn !== undefined ? { dependsOn: [...parsed.dependsOn] } : {}),
    ...(parsed.componentDependencies !== undefined
      ? { componentDependencies: [...parsed.componentDependencies] }
      : {}),
    ...(parsed.componentProbes !== undefined
      ? { componentProbes: [...parsed.componentProbes] }
      : {}),
    ...(parsed.singleInstance !== undefined
      ? {
          singleInstance:
            parsed.singleInstance === true ? true : { ...parsed.singleInstance },
        }
      : {}),
  };
}

export const BunApiRoleInputSchema = z
  .strictObject({
    ...CommonRoleFields,
    readinessProbeId: ApplicationRoleSchema.shape.readinessProbeId,
    portEnvironmentName: EnvironmentNameSchema.default('PORT'),
    healthPath: HealthPathSchema.default('/health'),
    healthJson: HealthJsonSchema.optional(),
    healthHeaders: HttpProbeHeadersSchema.optional(),
    readinessTimeoutMs: BootProbeTimeoutSchema.default(DEFAULT_BOOT_PROBE_TIMEOUT_MS),
    exclusive: ExclusiveResourceSchema.optional(),
    exclusiveResource: ExclusiveResourceSchema.shape.resource.optional(),
  })
  .superRefine((value, context) => {
    if (value.exclusive !== undefined && value.exclusiveResource !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['exclusive'],
        message: `bunApiRole ${value.id} accepts exclusive or exclusiveResource, not both`,
      });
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
  refuseDeclaredPort(input, 'bunApiRole');
  const parsed = BunApiRoleInputSchema.parse(input);
  const dir = normalizeRoleDir(parsed.dir);
  const exclusive =
    parsed.exclusive !== undefined
      ? { resource: parsed.exclusive.resource }
      : parsed.exclusiveResource !== undefined
        ? { resource: parsed.exclusiveResource }
        : undefined;
  return ApplicationRoleSchema.parse({
    id: parsed.id,
    entrypoint: parsed.entrypoint ?? joinRolePath(dir, 'dist/index.js'),
    portEnvironmentName: parsed.portEnvironmentName,
    ...(parsed.readinessProbeId !== undefined
      ? { readinessProbeId: parsed.readinessProbeId }
      : {}),
    readiness: {
      kind: 'http',
      path: parsed.healthPath,
      timeoutMs: parsed.readinessTimeoutMs,
      ...(parsed.healthJson !== undefined ? { json: parsed.healthJson } : {}),
      ...(parsed.healthHeaders !== undefined ? { headers: parsed.healthHeaders } : {}),
    },
    packageRoot: parsed.packageRoot ?? dir,
    cwd: parsed.cwd ?? dir,
    inputs: parsed.inputs ?? defaultRoleInputs(dir),
    outputs: parsed.outputs ?? [joinRolePath(dir, 'dist')],
    scripts: parsed.scripts ?? { ...DEFAULT_ROLE_SCRIPTS },
    ...commonRoleForwardFields(parsed),
    ...(parsed.args !== undefined ? { args: [...parsed.args] } : {}),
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
    readinessProbeId: ApplicationRoleSchema.shape.readinessProbeId,
    portEnvironmentName: EnvironmentNameSchema.default('PORT'),
    healthPath: HealthPathSchema.default('/api/health'),
    healthJson: HealthJsonSchema.optional(),
    healthHeaders: HttpProbeHeadersSchema.optional(),
    readinessTimeoutMs: BootProbeTimeoutSchema.default(DEFAULT_BOOT_PROBE_TIMEOUT_MS),
    /** Use Next.js `output: 'standalone'` (`<dir>/.next/standalone/server.js`) instead of `next start`. */
    standalone: z.boolean().optional(),
    /** Directories whose previous build files stay served one build longer; `[]` keeps none. */
    previousBuildAssets: z.array(CanonicalRelativePosixPathSchema).optional(),
  })
  .superRefine((value, context) => {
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
 *
 * Defaults `successExitCodes` to `[130, 143]`: the Next.js server exits with them after the stop it
 * was asked for, and without them every release records the stop of the old process as a failure.
 * Passing `successExitCodes` replaces that default.
 *
 * Defaults `previousBuildAssets` to the directory the server answers `/_next/static` from:
 * `<dir>/.next/static`, or `<dir>/.next/standalone/.next/static` for `standalone`, where the build
 * copies it beside `server.js`. A page loaded before a release then still finds the chunks of the
 * build that rendered it for one more build. The default is left out when the declared `outputs`
 * do not hold that directory; `previousBuildAssets: []` keeps nothing.
 */
export function nextAppRole(
  input: z.input<typeof NextAppRoleInputSchema>,
): ApplicationRole {
  refuseDeclaredPort(input, 'nextAppRole');
  const parsed = NextAppRoleInputSchema.parse(input);
  const dir = normalizeRoleDir(parsed.dir);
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
  const outputs = parsed.outputs ?? [joinRolePath(dir, '.next')];
  const previousBuildAssets =
    parsed.previousBuildAssets ??
    servedStaticAssets(
      joinRolePath(dir, standalone ? '.next/standalone/.next/static' : '.next/static'),
      outputs,
      runtimeStatePaths,
    );
  return ApplicationRoleSchema.parse({
    id: parsed.id,
    entrypoint,
    portEnvironmentName: parsed.portEnvironmentName,
    ...(parsed.readinessProbeId !== undefined
      ? { readinessProbeId: parsed.readinessProbeId }
      : {}),
    readiness: {
      kind: 'http',
      path: parsed.healthPath,
      timeoutMs: parsed.readinessTimeoutMs,
      ...(parsed.healthJson !== undefined ? { json: parsed.healthJson } : {}),
      ...(parsed.healthHeaders !== undefined ? { headers: parsed.healthHeaders } : {}),
    },
    packageRoot: parsed.packageRoot ?? dir,
    cwd: parsed.cwd ?? dir,
    inputs: parsed.inputs ?? defaultRoleInputs(dir),
    outputs,
    scripts: parsed.scripts ?? { ...DEFAULT_ROLE_SCRIPTS },
    runtimeStatePaths,
    ...(previousBuildAssets.length > 0 ? { previousBuildAssets } : {}),
    ...commonRoleForwardFields(parsed),
    successExitCodes: parsed.successExitCodes
      ? [...parsed.successExitCodes]
      : [...NEXT_SERVER_STOP_EXIT_CODES],
    ...(args !== undefined ? { args } : {}),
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
    exclusiveResource: ExclusiveResourceSchema.shape.resource.optional(),
    readiness: DeclaredBootProbeSchema.optional(),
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
  });
export type TelegramBotRoleInput = z.infer<typeof TelegramBotRoleInputSchema>;

/**
 * Compositional preset for a Telegram polling bot role.
 *
 * Requires an explicit `apiRoot` or `apiRootEnv` (never defaults to a public endpoint),
 * wires `createTelegramProbe` into the role's probes, sets exclusive polling ownership,
 * and leaves `readiness` unset unless the application configures `stateExporter`.
 */
export function telegramBotRole(
  input: z.input<typeof TelegramBotRoleInputSchema>,
): ApplicationRole {
  const parsed = TelegramBotRoleInputSchema.parse(input);
  const dir = normalizeRoleDir(parsed.dir);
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
    exclusive: { resource },
    probes: [telegramProbe, ...(parsed.probes ?? [])],
    ...commonRoleForwardFields(parsed),
    ...(parsed.args !== undefined ? { args: [...parsed.args] } : {}),
    ...(parsed.readiness !== undefined ? { readiness: parsed.readiness } : {}),
    ...(parsed.runtimeStatePaths !== undefined
      ? { runtimeStatePaths: [...parsed.runtimeStatePaths] }
      : {}),
  });
}
