import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { ReleasePublicSummarySourceSchema } from '../../../src/release-transition.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import {
  addSquashedVerdictOverlapIssues,
  PrismaSquashedMigrationsSchema,
} from '../adapters/prisma-migrations.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import { type HttpProbeHeaders, HttpProbeHeadersSchema } from '../contract/boot-probe.ts';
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
import { CanonicalProcessLogsSchema } from '../contract/release-process.ts';
import {
  DeploymentRouteRoleSchema,
  RouteTlsDeclarationSchema,
} from '../contract/routing.ts';
import { RuntimeResourceBudgetSchema } from '../contract/runtime-manifest.ts';
import { SingleInstanceSchema } from '../contract/single-instance.ts';
import {
  DevStandBootPolicySchema,
  DevStandPlatformsListSchema,
  DevStandProcessTypeSchema,
  DevStandProfilesListSchema,
} from '../dev-stand/platform-schemas.ts';
import { ExclusiveResourceSchema } from '../managed-application/application-role.ts';
import { ManagedApplicationResourceLimitsSchema } from '../managed-application/managed-application-universal-gates.ts';

export const AppScriptSchema = z.string().regex(/^[A-Za-z0-9:_.-]+$/);
export const MemoryMbSchema = z.number().int().min(64).max(65_536);

/** A root package script, or the script with the memory the node admits it under. */
export const AppScriptCommandSchema = z.union([
  AppScriptSchema,
  z.strictObject({ script: AppScriptSchema, memoryMb: MemoryMbSchema }),
]);
export type AppScriptCommand = z.infer<typeof AppScriptCommandSchema>;

const HealthPathSchema = z
  .string()
  .startsWith('/')
  .refine(
    (value) => !/[\s\r\n\0]/.test(value),
    'health path must not contain whitespace',
  );
export const BootProbeTimeoutSchema = z.number().int().min(100).max(30_000);
const JsonPrimitiveSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const StopMsSchema = z.number().int().min(1_000).max(600_000);
export const SliceSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@:-]*\.slice$/);

export const AppHealthSchema = z.union([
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
  /** Host platforms this role runs on in `devkit dev`; absent means both Linux and macOS. */
  platforms: DevStandPlatformsListSchema.optional(),
  /** Optional profile names (`devkit dev <cmd> --profile <name>`). */
  profiles: DevStandProfilesListSchema.optional(),
  /** Optional macOS `launchd` `ProcessType` (darwin roles only). */
  processType: DevStandProcessTypeSchema.optional(),
  /** Boot auto-start policy (`auto` or `manual`). */
  boot: DevStandBootPolicySchema.optional(),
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

export const AppRoleDevSchema = z.union([z.string().min(1), AppRoleDevConfigSchema]);
export type AppRoleDev = z.infer<typeof AppRoleDevSchema>;

export const RoleProbeListSchema = z.array(
  z.custom<ReleaseProbe>(isReleaseProbe, { error: 'release probe is invalid' }),
);

const AppRouteOverrideSchema = DeploymentRouteRoleSchema.pick({
  id: true,
  pathPrefix: true,
  logging: true,
  exposure: true,
});

export const AppRoutesDeclarationSchema = z.union([
  z.literal(false),
  z.array(AppRouteOverrideSchema).min(1),
]);

const AppStaticRouteOverrideSchema = DeploymentRouteRoleSchema.pick({
  id: true,
  logging: true,
  exposure: true,
}).extend({
  pathPrefix: z.literal('/').default('/'),
});

export const AppStaticRoutesDeclarationSchema = z.union([
  z.literal(false),
  z.array(AppStaticRouteOverrideSchema).min(1),
]);

export const AppRoutingModeSchema = z.enum(['managed', 'external']);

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
  /** Declared probe ids attached selectively to this role's component when `universalProbes` is set. */
  componentProbes: z.array(KebabIdentifierSchema).optional(),
  /** Local DEV stand configuration for `devkit-dev`. */
  dev: AppRoleDevSchema.optional(),
  /** What this role's own build and gates need, overriding the app's `resourceLimits`. */
  resourceLimits: ManagedApplicationResourceLimitsSchema.optional(),
  /**
   * The role cannot run beside a second instance of itself, as one that holds an
   * `exclusiveResource` cannot: a zero-downtime release pauses its route at the node's switch for
   * at most `maxPauseMs` and restarts it in place instead of starting a generation beside it.
   */
  singleInstance: SingleInstanceSchema.optional(),
};

const ListeningRole = {
  /** The environment variable the node fills with this role's issued port. */
  portEnvironmentName: EnvironmentNameSchema.default('PORT'),
  /** A post-activation probe id from this role's probes, in place of its derived release probe. */
  readiness: KebabIdentifierSchema.optional(),
  /** Routes on this role's passport placements. Omission derives one route named after the role; `false` disables managed routes for this role. */
  routes: AppRoutesDeclarationSchema.optional(),
  /** The certificate owner for every route on the role's domains. */
  tls: RouteTlsDeclarationSchema.optional(),
};

export const BunApiSchema = z.strictObject({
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

export const NextAppSchema = z.strictObject({
  preset: z.literal('nextApp'),
  ...RoleCommon,
  ...ListeningRole,
  health: AppHealthSchema.default('/'),
  /** Use Next.js `output: 'standalone'` instead of `next start`. */
  standalone: z.boolean().optional(),
  /** Arguments passed to the launcher before Next.js (for example `['--bun']`). */
  launcherArgs: z.array(z.string().min(1)).max(32).optional(),
});

export const BunWorkerSchema = z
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

export const TelegramBotSchema = z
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

export const AppRoleSchema = z.discriminatedUnion('preset', [
  BunApiSchema,
  NextAppSchema,
  BunWorkerSchema,
  TelegramBotSchema,
]);
export type AppRole = z.infer<typeof AppRoleSchema>;

export const AppReleaseTransitionSchema = z.strictObject({
  stateDirectory: CanonicalRelativePosixPathSchema,
  publicSummary: ReleasePublicSummarySourceSchema.optional(),
});

export const AppEnvDeclarationSchema = z.strictObject({
  secret: z.array(EnvironmentNameSchema).default([]),
  plain: z.record(EnvironmentNameSchema, z.string()).default({}),
});

export const AppEnvOverrideSchema = z.strictObject({
  secret: z.array(EnvironmentNameSchema).optional(),
  plain: z.record(EnvironmentNameSchema, z.string()).optional(),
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

export const PrismaMigrationSchema = z
  .strictObject({
    kind: z.literal('prisma'),
    /** The directory that holds `prisma/` (the schema and the migrations), relative to the root. */
    dir: RelativePathSchema.default('.'),
    /** Explicit schema path relative to the repository root; defaults to `<dir>/prisma/schema.prisma`. */
    schema: RelativePathSchema.optional(),
    /** Explicit Prisma 7 config file relative to the repository root. */
    config: RelativePathSchema.optional(),
    /** Package script (or `{ script, memoryMb }`) run to apply migrations; defaults to `db:deploy`. */
    script: AppScriptCommandSchema.optional(),
    /** Environment variable holding the database connection URL; defaults to `DATABASE_URL`. */
    databaseUrlEnv: EnvironmentNameSchema.optional(),
    /** Override destructive SQL pattern checked before automatic migration. */
    unsafeSqlPattern: z.string().min(1).optional(),
    maintenanceVerdicts: z.array(PrismaMaintenanceVerdictSchema).optional(),
    compatibilityVerdicts: z.array(PrismaCompatibilityVerdictSchema).optional(),
    /** Exact set of squashed migration IDs removed locally whose rows remain in `_prisma_migrations`. */
    squashedMigrations: PrismaSquashedMigrationsSchema.optional(),
    /** Where the migration runs relative to the candidate's builds; after them by default. */
    ordering: z.enum(['build-before-migrate', 'migrate-before-build']).optional(),
    /** Globs selecting database work in place of the inferred schema and config paths. */
    inputs: z.array(z.string().min(1)).min(1).optional(),
  })
  .superRefine((value, ctx) => {
    addSquashedVerdictOverlapIssues(value, ctx);
  });
export type PrismaMigration = z.infer<typeof PrismaMigrationSchema>;
