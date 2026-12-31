import { z } from 'zod';
import { TargetBindingStrategySchema } from '../../../src/release-availability.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import { ManagedApplicationShutdownBudgetSchema } from '../contract/managed-application-runtime.ts';
import { RelativePathSchema } from '../contract/paths.ts';
import {
  KebabIdentifierSchema,
  LeadingAlnumIdentifierSchema,
} from '../contract/primitives.ts';
import { isReleaseProbe } from '../contract/project-capability-guards.ts';
import { ReleaseProjectBaseSchema } from '../contract/project-schema.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import { SshAgentPolicySchema } from '../contract/ssh-agent-policy.ts';
import { DevStandLifecycleShape } from '../dev-stand/lifecycle-contract.ts';
import { DevStandDeploymentEnvironmentSchema } from '../dev-stand/platform-schemas.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../managed-application/managed-application-release-schema.ts';
import { ReleaseSummaryPolicySchema } from '../release/changelog-summary.ts';
import { ReleaseUnitKeySchema } from '../release/unit-contract.ts';
import {
  AppCapabilityShape,
  AppGateGraphSchema,
  AppPartSchema,
} from './app-capabilities.ts';
import { AppEnvironmentsSchema } from './app-environment-schemas.ts';
import { validateDeclaredAppEnvironments } from './app-environments.ts';
import {
  AppDatabaseSchema,
  AppEnvDeclarationSchema,
  AppReleaseTransitionSchema,
  type AppRole,
  AppRoleSchema,
  AppRoutingModeSchema,
  AppScriptCommandSchema,
  AppScriptSchema,
  type BunApiSchema,
  type BunWorkerSchema,
  type NextAppSchema,
  type PrismaMigration,
  PrismaMigrationSchema,
  RoleProbeListSchema,
  SliceSchema,
  type SqliteDatabase,
  SqliteDatabaseSchema,
  type StaticSiteSchema,
  type TelegramBotSchema,
} from './app-schemas.ts';

const ApplicationShape = ManagedApplicationReleaseDeclarationSchema.in.shape;

/**
 * A project's whole declaration: its roles and what is particular to it, nothing the node knows.
 *
 * Gates and builds come from `package.json` by convention, readiness from each role's preset,
 * ports and host roots from the node, domains from `.passport.json`, and local DEV stand roles
 * from `roles` and their `dev` overrides.
 */
export const AppDeclarationSchema = z
  .strictObject({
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
    /** Per-environment declarations and overrides; when set, unknown `-e <env>` values are refused. */
    environments: AppEnvironmentsSchema.optional(),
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
    /** Explicit reason why this application omits `availabilityMeasurement`. */
    availabilityMeasurementNotApplicable:
      ReleaseProjectBaseSchema.shape.availabilityMeasurementNotApplicable,
    /** Top-level release probes not bound to a single role process (such as public site or external checks). */
    probes: RoleProbeListSchema.optional(),
    /** Run these probes on every release and the others with their owning component. */
    universalProbes: ApplicationShape.universalProbes,
    /** Set `'external'` when an external reverse proxy owns routing and DevKit must derive no managed routes. */
    routing: AppRoutingModeSchema.optional(),
    /** Logs the node does not own and the numbers script of this application's observation epochs. */
    epochs: ReleaseProjectBaseSchema.shape.epochs,
    /** Capacity-aware artifact retention policy forwarded to the release engine. */
    retention: ReleaseProjectBaseSchema.shape.retention,
    retainedReleases: ReleaseProjectBaseSchema.shape.retainedReleases.optional(),
    lockWaitSeconds: ReleaseProjectBaseSchema.shape.lockWaitSeconds.optional(),
    candidate: ReleaseProjectBaseSchema.shape.candidate.partial().optional(),
    /** Product release target when its name differs from the deployment environment. */
    releaseTarget: ReleaseUnitKeySchema.optional(),
    /**
     * Whether each version's `CHANGELOG.md` section opens with a plain-text summary
     * (`productRelease.unit.summaryPolicy`); a release unit that names none is held to `'required'`.
     */
    summaryPolicy: ReleaseSummaryPolicySchema.optional(),
    /** Secret environment names required from the node's env file and non-secret plain variables. */
    env: AppEnvDeclarationSchema.optional(),
    /** Optional root package script run for code generation before builds, independent of `migrate: prisma()`. */
    generate: AppScriptCommandSchema.optional(),
    migrate: AppDatabaseSchema.optional(),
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
    /** Optional defaults for `devkit dev` when running this app as a local DEV stand. */
    dev: z
      .strictObject({
        slice: SliceSchema.optional(),
        deploymentEnvironment: DevStandDeploymentEnvironmentSchema.optional(),
        envFile: RelativePathSchema.optional(),
        ...DevStandLifecycleShape,
      })
      .optional(),
  })
  .superRefine((app, ctx) => {
    validateDeclaredAppEnvironments(app, ctx);
  });
export type AppDeclaration = z.infer<typeof AppDeclarationSchema>;

/** The presets whose role listens, on the port the node issues it in `portEnvironmentName` (`PORT` by default). */
const LISTENING_PRESETS = new Set<string>([
  'bunApi',
  'nextApp',
] satisfies AppRole['preset'][]);

/**
 * A role that still names a port is told what to do by name, before a schema calls the key unknown:
 * a listening role's port is the node's, and the port it is served on today is kept; a role with no
 * listener has no port at all.
 */
function refuseRolePort(input: unknown, preset: string, fallbackPortVar?: string): void {
  if (typeof input !== 'object' || input === null || !Object.hasOwn(input, 'port'))
    return;
  const named = `${preset} names port ${String(Reflect.get(input, 'port'))}`;
  const declaredPortVar = Reflect.get(input, 'portEnvironmentName');
  const portVar =
    typeof declaredPortVar === 'string' && declaredPortVar.length > 0
      ? declaredPortVar
      : fallbackPortVar && fallbackPortVar.length > 0
        ? fallbackPortVar
        : 'PORT';
  if (preset === 'staticSite')
    throw new ReleaseRefusal(
      'role-port-issued-by-node',
      `${named}, and a released site has none: the node's web server answers with its files. Delete port from staticSite({ ... }); a stand issues its dev server a port in ${portVar}`,
    );
  throw new ReleaseRefusal(
    'role-port-issued-by-node',
    LISTENING_PRESETS.has(preset)
      ? `${named}, and a role's port is issued by the node it runs on, in ${portVar}. Delete port from ${preset}({ ... }); the port the role is served on today is kept: the first release adopts it from the passport site whose target is this role (its port) or from the node's route, and keeps it across releases. Readiness is the role's health path on that port`
      : `${named}, and a ${preset} role listens on no port. Delete port from ${preset}({ ... })`,
  );
}

/** The short declaration in `devkit.config.ts`; it validates and reads nothing. */
export function defineApp(input: z.input<typeof AppDeclarationSchema>): AppDeclaration {
  const baseRoles = Object(input.roles);
  for (const role of Object.values(baseRoles))
    refuseRolePort(role, String(Object(role).preset));
  if (typeof input.environments === 'object' && input.environments !== null) {
    for (const envOverride of Object.values(input.environments)) {
      if (typeof envOverride !== 'object' || envOverride === null) continue;
      const envRoles = Reflect.get(envOverride, 'roles');
      if (typeof envRoles !== 'object' || envRoles === null) continue;
      for (const [roleId, roleOverride] of Object.entries(envRoles)) {
        const baseRole = Reflect.get(baseRoles, roleId);
        const basePreset =
          typeof baseRole === 'object' && baseRole !== null
            ? Reflect.get(baseRole, 'preset')
            : undefined;
        const basePortVar =
          typeof baseRole === 'object' && baseRole !== null
            ? Reflect.get(baseRole, 'portEnvironmentName')
            : undefined;
        refuseRolePort(
          roleOverride,
          typeof basePreset === 'string' ? basePreset : 'role',
          typeof basePortVar === 'string' ? basePortVar : undefined,
        );
      }
    }
  }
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

/**
 * A site of files: its package's `build` leaves them, the node's web server answers with them, and
 * they stay reachable while every process of the application is down. A stand serves it live.
 */
export function staticSite(input: PresetInput<typeof StaticSiteSchema> = {}): AppRole {
  return preset('staticSite', input);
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

/**
 * One SQLite file that outlives every release, told to every role in `DATABASE_PATH`.
 *
 * With `dir` the release applies its migrations before activation; without it the application
 * applies its own as it opens the file. Either way a copy of the file is taken first, and a
 * rollback leaves the data as it is.
 */
export function sqlite(
  input: Omit<z.input<typeof SqliteDatabaseSchema>, 'kind'> = {},
): SqliteDatabase {
  return SqliteDatabaseSchema.parse({ kind: 'sqlite', ...input });
}
