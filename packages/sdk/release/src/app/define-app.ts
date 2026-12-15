import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { TargetBindingStrategySchema } from '../../../src/release-availability.ts';
import { ReleasePublicSummarySourceSchema } from '../../../src/release-transition.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import { type HttpProbeHeaders, HttpProbeHeadersSchema } from '../contract/boot-probe.ts';
import { ManagedApplicationShutdownBudgetSchema } from '../contract/managed-application-runtime.ts';
import {
  CanonicalRelativePosixPathSchema,
  RelativePathSchema,
} from '../contract/paths.ts';
import {
  EnvironmentNameSchema,
  KebabIdentifierSchema,
  LeadingAlnumIdentifierSchema,
  PortSchema,
  ServiceUnitSchema,
} from '../contract/primitives.ts';
import { isReleaseProbe } from '../contract/project-capability-guards.ts';
import {
  ReleaseProjectBaseSchema,
  SshAgentPolicySchema,
} from '../contract/project-schema.ts';
import { CanonicalProcessLogsSchema } from '../contract/release-process.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import {
  DeploymentRouteRoleSchema,
  RouteTlsDeclarationSchema,
} from '../contract/routing.ts';
import { RuntimeResourceBudgetSchema } from '../contract/runtime-manifest.ts';
import { DevStandLifecycleShape } from '../dev-stand/lifecycle-contract.ts';
import { ExclusiveResourceSchema } from '../managed-application/application-role.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../managed-application/managed-application-release-schema.ts';
import { ManagedApplicationResourceLimitsSchema } from '../managed-application/managed-application-universal-gates.ts';
import { ReleaseUnitKeySchema } from '../release/unit-contract.ts';
import {
  AppCapabilityShape,
  AppGateGraphSchema,
  AppPartSchema,
  AppScriptCommandSchema,
  AppScriptSchema,
} from './app-capabilities.ts';

const HealthPathSchema = z
  .string()
  .startsWith('/')
  .refine(
    (value) => !/[\s\r\n\0]/.test(value),
    'health path must not contain whitespace',
  );
const BootProbeTimeoutSchema = z.number().int().min(100).max(30_000);
const JsonPrimitiveSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const StopMsSchema = z.number().int().min(1_000).max(600_000);
const SliceSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@:-]*\.slice$/);

const AppHealthSchema = z.union([
  HealthPathSchema,
  z.strictObject({
    path: HealthPathSchema,
    json: z.record(z.string().min(1), JsonPrimitiveSchema).optional(),
    headers: HttpProbeHeadersSchema.optional(),
    timeoutMs: BootProbeTimeoutSchema.optional(),
  }),
]);
export type AppHealth = z.infer<typeof AppHealthSchema>;

/** Normalizes a role's health declaration into its path, optional JSON assertions, headers, and timeout. */
export function appHealthSpec(health: AppHealth): {
  path: string;
  json?: Record<string, string | number | boolean | null>;
  headers?: HttpProbeHeaders;
  timeoutMs?: number;
} {
  return typeof health === 'string'
    ? { path: health }
    : {
        path: health.path,
        ...(health.json !== undefined ? { json: health.json } : {}),
        ...(health.headers !== undefined ? { headers: health.headers } : {}),
        ...(health.timeoutMs !== undefined ? { timeoutMs: health.timeoutMs } : {}),
      };
}

const AppRoleDevCommandSchema = z.union([
  z.string().min(1),
  z.strictObject({
    executable: z.string().min(1),
    args: z.array(z.string()).default([]),
  }),
]);

const AppRoleDevConfigSchema = z.strictObject({
  /** Command that runs this role in the local DEV stand; derived from the preset when omitted. */
  command: AppRoleDevCommandSchema.optional(),
  /** Fixed local development port override for listening roles; falls back to `.passport.json` development placement or dynamic reservation. */
  port: PortSchema.optional(),
  /** Memory limit in MiB for the local DEV stand unit. */
  memoryMb: z.number().int().min(64).max(16_384).optional(),
  /** Role ids that must be ready before this role starts in the DEV stand. */
  after: z.array(LeadingAlnumIdentifierSchema).optional(),
  /** Role-specific env file for the DEV stand, relative to the repository root. */
  envFile: RelativePathSchema.optional(),
  /** Plain environment variables injected in the DEV stand. */
  environment: z.record(EnvironmentNameSchema, z.string()).optional(),
  stopTimeoutMs: StopMsSchema.optional(),
  memoryPause: z
    .union([
      z.strictObject({ mode: z.literal('pausable'), reason: z.string().min(1) }),
      z.strictObject({ mode: z.literal('keep'), reason: z.string().min(1) }),
    ])
    .optional(),
  readiness: z
    .strictObject({
      url: z.url().optional(),
      path: HealthPathSchema.optional(),
      headers: HttpProbeHeadersSchema.optional(),
      timeoutMs: z.number().int().min(500).max(300_000).optional(),
      intervalMs: z.number().int().min(50).max(10_000).optional(),
    })
    .optional(),
});

const AppRoleDevSchema = z.union([z.string().min(1), AppRoleDevConfigSchema]);
export type AppRoleDev = z.infer<typeof AppRoleDevSchema>;

const RoleProbeListSchema = z.array(
  z.custom<ReleaseProbe>(isReleaseProbe, { error: 'role probe is invalid' }),
);

const RoleCommon = {
  /** The package directory of the role, relative to the repository root. */
  dir: RelativePathSchema.default('.'),
  /** What the role runs, relative to the repository root; the preset's default otherwise. */
  entry: RelativePathSchema.optional(),
  /** Explicit systemd `.service` unit override for this role. */
  unit: ServiceUnitSchema.optional(),
  /** Absolute production launcher for this role, overriding the application's launcher. */
  launcher: AbsolutePathSchema.optional(),
  /** The running role's memory and CPU budget, independent of build limits. */
  budget: RuntimeResourceBudgetSchema.optional(),
  /** Custom log files relative to the deployment state root. */
  logs: CanonicalProcessLogsSchema.optional(),
  /** Writable directories inside the role's outputs, relative to the release root. */
  runtimeStatePaths: z.array(CanonicalRelativePosixPathSchema).optional(),
  /** Role-specific non-secret environment variables merged on top of `app.env.plain`. */
  env: z.record(EnvironmentNameSchema, z.string()).optional(),
  /** Paths whose change selects this role, beside its own directory and workspace dependencies. */
  inputs: z.array(z.string().min(1)).min(1).optional(),
  /** Additional non-port arguments passed to the role entrypoint. */
  args: z.array(z.string()).optional(),
  /** How long the role may take to stop before it is killed. */
  stopMs: StopMsSchema.optional(),
  /** Additional release probes bound to this role. */
  probes: RoleProbeListSchema.optional(),
  /** Local DEV stand configuration for `devkit-dev`. */
  dev: AppRoleDevSchema.optional(),
  /** What this role's own build and gates need, overriding the app's `resourceLimits`. */
  resourceLimits: ManagedApplicationResourceLimitsSchema.optional(),
};

const ListeningRole = {
  /** The environment variable the node fills with this role's issued port. */
  portEnvironmentName: EnvironmentNameSchema.default('PORT'),
  /** A post-activation probe id from this role's probes, in place of its derived release probe. */
  readiness: KebabIdentifierSchema.optional(),
  /** Routes on this role's passport placements. Omission derives one route named after the role. */
  routes: z
    .array(
      DeploymentRouteRoleSchema.pick({
        id: true,
        pathPrefix: true,
        logging: true,
        exposure: true,
      }),
    )
    .min(1)
    .optional(),
  /** The certificate owner for every route on the role's domains. */
  tls: RouteTlsDeclarationSchema.optional(),
};

const BunApiSchema = z.strictObject({
  preset: z.literal('bunApi'),
  ...RoleCommon,
  ...ListeningRole,
  /** The path (or path + expected JSON fields / headers / timeoutMs) the role answers its readiness on. */
  health: AppHealthSchema.default('/health'),
  /** The external session the role alone may hold, such as a bot's polling. */
  polls: z.literal('telegram').optional(),
  /** Explicit exclusive resource override (for example a fixed bot polling resource key). */
  exclusiveResource: ExclusiveResourceSchema.shape.resource.optional(),
});
const NextAppSchema = z.strictObject({
  preset: z.literal('nextApp'),
  ...RoleCommon,
  ...ListeningRole,
  health: AppHealthSchema.default('/'),
  /** Use Next.js `output: 'standalone'` instead of `next start`. */
  standalone: z.boolean().optional(),
  /** Arguments passed to the launcher before Next.js (for example `['--bun']`). */
  launcherArgs: z.array(z.string().min(1)).max(32).optional(),
});
const BunWorkerSchema = z
  .strictObject({
    preset: z.literal('bunWorker'),
    ...RoleCommon,
    /** The external session the worker alone may hold, such as a bot's polling. */
    polls: z.literal('telegram').optional(),
    /** Explicit exclusive resource override. */
    exclusiveResource: ExclusiveResourceSchema.shape.resource.optional(),
  })
  .refine((role) => typeof role.dev !== 'object' || role.dev.port === undefined, {
    message: 'bunWorker listens on no port and cannot declare dev.port',
    path: ['dev', 'port'],
  });
const TelegramBotReadinessSchema = z.strictObject({
  kind: z.literal('application-state'),
  timeoutMs: BootProbeTimeoutSchema.default(5_000),
});

const TelegramBotSchema = z
  .strictObject({
    preset: z.literal('telegramBot'),
    ...RoleCommon,
    /** The variable the bot reads its token from. */
    token: EnvironmentNameSchema.default('BOT_TOKEN'),
    /** The Bot API the bot polls, named rather than assumed. */
    apiRoot: z.url().optional(),
    apiRootEnv: EnvironmentNameSchema.optional(),
    /** Explicit exclusive resource override (defaults to `telegram-polling:<app>[-<role>]`). */
    exclusiveResource: ExclusiveResourceSchema.shape.resource.optional(),
    /** Optional application-state boot readiness proof when `stateExporter` is configured. */
    readiness: TelegramBotReadinessSchema.optional(),
  })
  .refine((role) => (role.apiRoot === undefined) !== (role.apiRootEnv === undefined), {
    message:
      'telegramBot names the Bot API it polls once: apiRoot (its URL) or apiRootEnv (the variable that holds it)',
  })
  .refine((role) => typeof role.dev !== 'object' || role.dev.port === undefined, {
    message: 'telegramBot listens on no port and cannot declare dev.port',
    path: ['dev', 'port'],
  });

const AppRoleSchema = z.discriminatedUnion('preset', [
  BunApiSchema,
  NextAppSchema,
  BunWorkerSchema,
  TelegramBotSchema,
]);
export type AppRole = z.infer<typeof AppRoleSchema>;

const AppReleaseTransitionSchema = z.strictObject({
  stateDirectory: CanonicalRelativePosixPathSchema,
  publicSummary: ReleasePublicSummarySourceSchema.optional(),
});

const PrismaMaintenanceVerdictSchema = z.strictObject({
  migration: z.string().min(1),
  sha256: Sha256HexSchema,
  reason: z.string().min(1),
});

const PrismaCompatibilityVerdictSchema = z.strictObject({
  migration: z.string().min(1),
  sha256: Sha256HexSchema,
  compatibility: z.enum(['online-compatible', 'maintenance-required']),
  reason: z.string().min(1),
});

const PrismaMigrationSchema = z.strictObject({
  kind: z.literal('prisma'),
  /** The directory that holds `prisma/` (the schema and the migrations), relative to the root. */
  dir: RelativePathSchema.default('.'),
  /** Explicit schema path relative to the repository root; defaults to `<dir>/prisma/schema.prisma`. */
  schema: RelativePathSchema.optional(),
  /** Explicit Prisma 7 config file relative to the repository root. */
  config: RelativePathSchema.optional(),
  /** Environment variable holding the database connection URL; defaults to `DATABASE_URL`. */
  databaseUrlEnv: EnvironmentNameSchema.optional(),
  /** Override destructive SQL pattern checked before automatic migration. */
  unsafeSqlPattern: z.string().min(1).optional(),
  maintenanceVerdicts: z.array(PrismaMaintenanceVerdictSchema).optional(),
  compatibilityVerdicts: z.array(PrismaCompatibilityVerdictSchema).optional(),
  /** Where the migration runs relative to the candidate's builds; after them by default. */
  ordering: z.enum(['build-before-migrate', 'migrate-before-build']).optional(),
  /** Globs selecting database work in place of the inferred schema and config paths. */
  inputs: z.array(z.string().min(1)).min(1).optional(),
});
export type PrismaMigration = z.infer<typeof PrismaMigrationSchema>;

const ApplicationShape = ManagedApplicationReleaseDeclarationSchema.in.shape;

/**
 * A project's whole declaration: its roles and what is particular to it, nothing the node knows.
 *
 * Gates and builds come from `package.json` by convention, readiness from each role's preset,
 * ports and host roots from the node, domains from `.passport.json`, and local DEV stand roles
 * from `roles` and their `dev` overrides.
 */
export const AppDeclarationSchema = z.strictObject({
  kind: z.literal('devkit-app/v1').default('devkit-app/v1'),
  id: LeadingAlnumIdentifierSchema,
  branch: z.string().min(1).default('main'),
  roles: z.record(LeadingAlnumIdentifierSchema, AppRoleSchema).refine(
    (roles) => {
      const count = Object.keys(roles).length;
      return count >= 1 && count <= 32;
    },
    { message: 'declares between one and thirty-two roles' },
  ),
  /** Workspace packages no process runs, each a component of its own, keyed by id. */
  parts: z.record(KebabIdentifierSchema, AppPartSchema).optional(),
  /** Optional runtime override; when omitted, the node supplies the launcher and OS identity defaults to the app id. */
  runtime: ApplicationShape.runtime.optional(),
  /** Optional resource budget override; defaults to 512 MiB / 100% CPU when omitted. */
  budget: ApplicationShape.resourceBudget.optional(),
  /** Optional gate/build memory limits forwarded to managed application admission. */
  resourceLimits: ApplicationShape.resourceLimits,
  /** Optional application-state snapshot exporter contract for `bindReleasedApplication` and `application-state` readiness. */
  stateExporter: ApplicationShape.stateExporter,
  /** Optional graceful shutdown budget override forwarded to the managed application declaration. */
  shutdown: ManagedApplicationShutdownBudgetSchema.optional(),
  /** Optional SSH agent policy for outer hosts (`'none'` forces explicit `IdentityFile`). */
  sshAgent: SshAgentPolicySchema.optional(),
  /** Optional release transition state directory and public summary source. */
  releaseTransition: AppReleaseTransitionSchema.optional(),
  /** Optional process activation strategy (`'zero-downtime'` or `'disruptive'`). */
  processActivation: TargetBindingStrategySchema.optional(),
  /** Explicit monitoring of availability during activation, replacing the HTTP default. */
  availabilityMeasurement: ReleaseProjectBaseSchema.shape.availabilityMeasurement,
  /** Run these probes on every release and the others with their owning component. */
  universalProbes: ApplicationShape.universalProbes,
  retainedReleases: ReleaseProjectBaseSchema.shape.retainedReleases.optional(),
  lockWaitSeconds: ReleaseProjectBaseSchema.shape.lockWaitSeconds.optional(),
  candidate: ReleaseProjectBaseSchema.shape.candidate.partial().optional(),
  /** Product release target when its name differs from the deployment environment. */
  releaseTarget: ReleaseUnitKeySchema.optional(),
  /** Secret environment names required from the node's env file and non-secret plain variables. */
  env: z
    .strictObject({
      secret: z.array(EnvironmentNameSchema).default([]),
      plain: z.record(EnvironmentNameSchema, z.string()).default({}),
    })
    .optional(),
  /** Optional root package script run for code generation before builds, independent of `migrate: prisma()`. */
  generate: AppScriptCommandSchema.optional(),
  migrate: PrismaMigrationSchema.optional(),
  gates: z
    .strictObject({
      /** A root script run with the gates, beside `check` and `test`. */
      lifecycle: AppScriptSchema.optional(),
      /** `true` runs declared gates on the source checkout; a script list adds universal source gates. */
      source: z.union([z.boolean(), z.array(AppScriptSchema).min(1)]).optional(),
      /** Attach each subpackage role's own `check`/`test` scripts as per-role gates; defaults to `true`. */
      perRole: z
        .union([z.boolean(), z.array(z.enum(['check', 'test'])).min(1)])
        .optional(),
      /** Gates of the repository ordered by their dependencies, each with its package and memory. */
      graph: AppGateGraphSchema.optional(),
    })
    .optional(),
  /** Directories under the runtime root the deployment keeps across releases. */
  state: z.array(RelativePathSchema).optional(),
  inputs: z.strictObject({ ignore: z.array(z.string().min(1)).min(1) }).optional(),
  /** Explicit shipping top-level paths; defaults to tracked top-level entries minus `docs`. */
  ship: z.array(RelativePathSchema).min(1).optional(),
  /** Patterns that mark a line of the combined log as a runtime error; defaults to fatal JS signals. */
  errors: z.array(z.string().min(1)).min(1).optional(),
  onFailedVerification: z.enum(['rollback', 'manual']).optional(),
  /**
   * The probe that judges the primary role after activation, in place of the one its preset
   * derives; its id, phase and process are the role's.
   */
  readiness: z
    .custom<ReleaseProbe>(isReleaseProbe, { error: 'readiness probe is invalid' })
    .optional(),
  ...AppCapabilityShape,
  /** Optional defaults for `devkit-dev` when running this app as a local DEV stand. */
  dev: z
    .strictObject({
      slice: SliceSchema.optional(),
      envFile: RelativePathSchema.optional(),
      ...DevStandLifecycleShape,
    })
    .optional(),
});
export type AppDeclaration = z.infer<typeof AppDeclarationSchema>;

/** The presets whose role listens, on the port the node issues it in `portEnvironmentName` (`PORT` by default). */
const LISTENING_PRESETS = new Set(['bunApi', 'nextApp']);

/**
 * A role that still names a port is told what to do by name, before a schema calls the key unknown:
 * a listening role's port is the node's, and the port it is served on today is kept; a role with no
 * listener has no port at all.
 */
function refuseRolePort(input: unknown, preset: string): void {
  if (typeof input !== 'object' || input === null || !Object.hasOwn(input, 'port'))
    return;
  const named = `${preset} names port ${String(Reflect.get(input, 'port'))}`;
  const declaredPortVar = Reflect.get(input, 'portEnvironmentName');
  const portVar =
    typeof declaredPortVar === 'string' && declaredPortVar.length > 0
      ? declaredPortVar
      : 'PORT';
  throw new ReleaseRefusal(
    'role-port-issued-by-node',
    LISTENING_PRESETS.has(preset)
      ? `${named}, and a role's port is issued by the node it runs on, in ${portVar}. Delete port from ${preset}({ ... }); the port the role is served on today is kept: the first release adopts it from the passport site whose target is this role (its port) or from the node's route, and keeps it across releases. Readiness is the role's health path on that port`
      : `${named}, and a ${preset} role listens on no port. Delete port from ${preset}({ ... })`,
  );
}

/** The short declaration in `devkit.config.ts`; it validates and reads nothing. */
export function defineApp(input: z.input<typeof AppDeclarationSchema>): AppDeclaration {
  for (const role of Object.values(Object(input.roles)))
    refuseRolePort(role, String(Object(role).preset));
  return AppDeclarationSchema.parse(input);
}

type PresetInput<Schema extends z.ZodType> = Omit<z.input<Schema>, 'preset'>;

function preset(name: AppRole['preset'], input: object): AppRole {
  refuseRolePort(input, name);
  return AppRoleSchema.parse({ preset: name, ...input });
}

/** A Bun HTTP API: readiness `GET /health` on the port the node issues it. */
export function bunApi(input: PresetInput<typeof BunApiSchema> = {}): AppRole {
  return preset('bunApi', input);
}

/** A Next.js application served by `next start`: readiness `GET /`. */
export function nextApp(input: PresetInput<typeof NextAppSchema> = {}): AppRole {
  return preset('nextApp', input);
}

/** A Bun process with no listener. */
export function bunWorker(input: PresetInput<typeof BunWorkerSchema> = {}): AppRole {
  return preset('bunWorker', input);
}

/** A Telegram bot on long polling: it alone holds the polling session. */
export function telegramBot(input: PresetInput<typeof TelegramBotSchema>): AppRole {
  return preset('telegramBot', input);
}

/** Prisma migrations under `<dir>/prisma`, generated before the builds and deployed before activation. */
export function prisma(
  input: Omit<z.input<typeof PrismaMigrationSchema>, 'kind'> = {},
): PrismaMigration {
  return PrismaMigrationSchema.parse({ kind: 'prisma', ...input });
}
