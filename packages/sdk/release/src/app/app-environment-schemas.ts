import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { TargetBindingStrategySchema } from '../../../src/release-availability.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import {
  CanonicalRelativePosixPathSchema,
  RelativePathSchema,
} from '../contract/paths.ts';
import {
  EnvironmentNameSchema,
  KebabIdentifierSchema,
  LeadingAlnumIdentifierSchema,
  ServiceUnitSchema,
} from '../contract/primitives.ts';
import { isReleaseProbe } from '../contract/project-capability-guards.ts';
import { ReleaseProjectBaseSchema } from '../contract/project-schema.ts';
import { CanonicalProcessLogsSchema } from '../contract/release-process.ts';
import { RouteTlsDeclarationSchema } from '../contract/routing.ts';
import { RuntimeResourceBudgetSchema } from '../contract/runtime-manifest.ts';
import { SingleInstanceSchema } from '../contract/single-instance.ts';
import { StaticServingSchema } from '../contract/static-site-contract.ts';
import { ExclusiveResourceSchema } from '../managed-application/application-role.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../managed-application/managed-application-release-schema.ts';
import { ManagedApplicationResourceLimitsSchema } from '../managed-application/managed-application-universal-gates.ts';
import { ReleaseUnitKeySchema } from '../release/unit-contract.ts';
import {
  AppEnvOverrideSchema,
  AppHealthSchema,
  AppReleaseTransitionSchema,
  AppRoutesDeclarationSchema,
  AppRoutingModeSchema,
  AppStaticRoutesDeclarationSchema,
  BootProbeTimeoutSchema,
  PrismaMigrationSchema,
  RoleProbeListSchema,
  StopMsSchema,
} from './app-schemas.ts';
import { ENVIRONMENT_NAME_RE } from './release-env-flag.ts';

const ApplicationShape = ManagedApplicationReleaseDeclarationSchema.in.shape;

const EnvironmentKeySchema = z.string().regex(ENVIRONMENT_NAME_RE, {
  error: 'environment name must be lowercase letters, digits, or hyphens',
});

/** Partial static serving override with zero `.default()` values so base fields are never clobbered. */
const StaticServingOverrideSchema = z.strictObject({
  root: StaticServingSchema.shape.root.optional(),
  cleanUrls: z.boolean().optional(),
  immutablePrefixes: StaticServingSchema.shape.immutablePrefixes.unwrap().optional(),
  notFoundPage: StaticServingSchema.shape.notFoundPage,
});

const AppPartEnvOverrideSchema = z.strictObject({
  dir: RelativePathSchema.optional(),
  inputs: z.array(z.string().min(1)).min(1).optional(),
  dependsOn: z.array(KebabIdentifierSchema).optional(),
  runs: z
    .array(z.enum(['check', 'test', 'build']))
    .min(1)
    .optional(),
  outputs: z.array(RelativePathSchema).min(1).optional(),
  serving: StaticServingOverrideSchema.optional(),
  targetId: KebabIdentifierSchema.optional(),
  routes: AppStaticRoutesDeclarationSchema.optional(),
  tls: RouteTlsDeclarationSchema.optional(),
  componentProbes: z.array(KebabIdentifierSchema).optional(),
  resourceLimits: ManagedApplicationResourceLimitsSchema.optional(),
});
export type AppPartEnvOverride = z.infer<typeof AppPartEnvOverrideSchema>;

const TelegramBotReadinessOverrideSchema = z.strictObject({
  kind: z.literal('application-state'),
  timeoutMs: BootProbeTimeoutSchema.optional(),
});

/** Per-environment role override with zero `.default()` values; merged roles are re-validated through `AppRoleSchema`. */
const AppRoleEnvOverrideSchema = z.strictObject({
  dir: RelativePathSchema.optional(),
  entry: RelativePathSchema.optional(),
  unit: ServiceUnitSchema.optional(),
  launcher: AbsolutePathSchema.optional(),
  budget: RuntimeResourceBudgetSchema.optional(),
  logs: CanonicalProcessLogsSchema.optional(),
  runtimeStatePaths: z.array(CanonicalRelativePosixPathSchema).optional(),
  env: z.record(EnvironmentNameSchema, z.string()).optional(),
  inputs: z.array(z.string().min(1)).min(1).optional(),
  args: z.array(z.string()).optional(),
  stopMs: StopMsSchema.optional(),
  probes: RoleProbeListSchema.optional(),
  componentProbes: z.array(KebabIdentifierSchema).optional(),
  resourceLimits: ManagedApplicationResourceLimitsSchema.optional(),
  portEnvironmentName: EnvironmentNameSchema.optional(),
  readiness: z
    .union([KebabIdentifierSchema, TelegramBotReadinessOverrideSchema])
    .optional(),
  routes: AppRoutesDeclarationSchema.optional(),
  tls: RouteTlsDeclarationSchema.optional(),
  health: AppHealthSchema.optional(),
  polls: z.literal('telegram').optional(),
  exclusiveResource: ExclusiveResourceSchema.shape.resource.optional(),
  singleInstance: SingleInstanceSchema.optional(),
  standalone: z.boolean().optional(),
  launcherArgs: z.array(z.string().min(1)).max(32).optional(),
  token: EnvironmentNameSchema.optional(),
  apiRoot: z.url().optional(),
  apiRootEnv: EnvironmentNameSchema.optional(),
});
export type AppRoleEnvOverride = z.infer<typeof AppRoleEnvOverrideSchema>;

const AppEnvironmentOverrideSchema = z
  .strictObject({
    branch: z.string().min(1).optional(),
    releaseTarget: ReleaseUnitKeySchema.optional(),
    roles: z.record(LeadingAlnumIdentifierSchema, AppRoleEnvOverrideSchema).optional(),
    parts: z.record(KebabIdentifierSchema, AppPartEnvOverrideSchema).optional(),
    probes: RoleProbeListSchema.optional(),
    universalProbes: ApplicationShape.universalProbes,
    availabilityMeasurement: ReleaseProjectBaseSchema.shape.availabilityMeasurement,
    availabilityMeasurementNotApplicable:
      ReleaseProjectBaseSchema.shape.availabilityMeasurementNotApplicable,
    epochs: ReleaseProjectBaseSchema.shape.epochs,
    retention: ReleaseProjectBaseSchema.shape.retention,
    retainedReleases: ReleaseProjectBaseSchema.shape.retainedReleases.optional(),
    processActivation: TargetBindingStrategySchema.optional(),
    onFailedVerification: z.enum(['rollback', 'manual']).optional(),
    readiness: z
      .custom<ReleaseProbe>(isReleaseProbe, { error: 'readiness probe is invalid' })
      .optional(),
    routing: AppRoutingModeSchema.optional(),
    env: AppEnvOverrideSchema.optional(),
    state: z.array(RelativePathSchema).optional(),
    releaseTransition: AppReleaseTransitionSchema.optional(),
    errors: z.array(z.string().min(1)).min(1).optional(),
    migrate: PrismaMigrationSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.availabilityMeasurement !== undefined &&
      value.availabilityMeasurementNotApplicable !== undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['availabilityMeasurementNotApplicable'],
        message:
          'cannot declare both availabilityMeasurement and availabilityMeasurementNotApplicable in the same environment',
      });
    }
  });
export type AppEnvironmentOverride = z.infer<typeof AppEnvironmentOverrideSchema>;

export const AppEnvironmentsSchema = z
  .record(EnvironmentKeySchema, AppEnvironmentOverrideSchema)
  .refine((environments) => Object.keys(environments).length >= 1, {
    message: 'environments must declare at least one environment',
  });
