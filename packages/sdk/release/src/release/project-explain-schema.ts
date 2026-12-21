import { z } from 'zod';
import { BuildModeSchema, BuildSiteSchema } from '../build/build-mode.ts';
import { ReleaseCommandSchema } from '../contract/command-schema.ts';
import {
  ReleaseBuildCommandSchema,
  ReleaseGateCommandSchema,
} from '../contract/commands.ts';
import { ReleaseProbePhaseSchema } from '../contract/probe-phase.ts';
import { ReleaseProcessSchema } from '../contract/release-process.ts';
import { DeploymentRouteLoggingPolicySchema } from '../contract/route-logging.ts';
import { RouteExposureSchema } from '../contract/routing.ts';
import { SingleInstanceSchema } from '../contract/single-instance.ts';
import { TrafficSwitchingExplanationSchema } from '../contract/traffic-switching.ts';
import { DeploymentFactsReadSchema } from '../deployment/node-facts.ts';
import { ExecutionCapabilitySchema } from '../system/execution-capability.ts';

/** Canonical schema identifier for `devkit-release explain --json` output. */
export const RELEASE_EXPLAIN_SCHEMA = 'release-explain/v1';

/** The fields of a bound project only its node answers, as `explain` names them. */
export const NODE_ANSWERED_FIELDS: readonly string[] = [
  'sshHost',
  'repositoryRoot',
  'runtimeRoot',
  'environmentFile',
  'productRelease.registryFile',
];

/** What `explain` says of the node: what it answered, or that it was not asked. */
export const ExplainedNodeFactsSchema = z.union([
  z.strictObject({
    resolvedOn: z.literal('node'),
    fields: z.array(z.string().min(1)),
    ask: z.string().min(1),
  }),
  z.strictObject({
    ...DeploymentFactsReadSchema.shape,
    node: z.string().min(1),
  }),
]);
export type ExplainedNodeFacts = z.infer<typeof ExplainedNodeFactsSchema>;

/** One role of the resolved release plan (process/unit or static serving target). */
export const ReleaseExplainRoleSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(['systemd', 'docker', 'static', 'process']),
  process: z.string().min(1).nullable(),
  unit: z.string().min(1).nullable(),
  executable: z.string().min(1).nullable(),
  cwd: z.string().min(1).nullable(),
  launcher: z.string().min(1).nullable(),
  launcherArgs: z.array(z.string()),
  args: z.array(z.string()),
  portEnv: z.array(z.string().min(1)),
  singleInstance: SingleInstanceSchema.nullable(),
  exclusiveResource: z.string().min(1).nullable(),
  dependsOn: z.array(z.string().min(1)),
  probes: z.array(z.string().min(1)),
  stopTimeoutMs: z.number().int().positive().nullable(),
  outputs: z.array(z.string().min(1)),
});
export type ReleaseExplainRole = z.infer<typeof ReleaseExplainRoleSchema>;

/** One component in the resolved component graph of the release plan. */
export const ReleaseExplainComponentSchema = z.strictObject({
  id: z.string().min(1),
  inputs: z.array(z.string().min(1)),
  outputs: z.array(z.string().min(1)),
  dependencies: z.array(z.string().min(1)),
  gates: z.array(z.string().min(1)),
  builds: z.array(z.string().min(1)),
  probes: z.array(z.string().min(1)),
});
export type ReleaseExplainComponent = z.infer<typeof ReleaseExplainComponentSchema>;

/** One serialized release probe entry (runtime functions serialize as `[function <name>]`). */
export const ReleaseExplainProbeSchema = z.looseObject({
  id: z.string().min(1),
  phase: ReleaseProbePhaseSchema,
  process: z.string().min(1).optional(),
  dependsOn: z.array(z.string().min(1)).optional(),
  verify: z.string().min(1),
});
export type ReleaseExplainProbe = z.infer<typeof ReleaseExplainProbeSchema>;

const ReleaseExplainRouteTlsSchema = z.discriminatedUnion('owner', [
  z.strictObject({ owner: z.literal('none') }),
  z.strictObject({
    owner: z.literal('node-owned'),
    certificateFile: z.string().min(1),
    keyFile: z.string().min(1),
  }),
  z.strictObject({
    owner: z.literal('external'),
    certificateFile: z.string().min(1),
    keyFile: z.string().min(1),
  }),
]);

/** One declared route role in the resolved release plan. */
export const ReleaseExplainRouteSchema = z.strictObject({
  id: z.string().min(1),
  targetId: z.string().min(1),
  pathPrefix: z.string().min(1),
  exposure: RouteExposureSchema.nullable(),
  tls: ReleaseExplainRouteTlsSchema,
  logging: DeploymentRouteLoggingPolicySchema.optional(),
});
export type ReleaseExplainRoute = z.infer<typeof ReleaseExplainRouteSchema>;

const ReleaseExplainCommandsSchema = z.strictObject({
  gates: ReleaseCommandSchema,
  install: ReleaseCommandSchema,
  sourceInstall: ReleaseCommandSchema.optional(),
  generate: ReleaseCommandSchema.optional(),
  build: ReleaseCommandSchema,
  postBuild: ReleaseCommandSchema.optional(),
  preflight: ReleaseCommandSchema.optional(),
});

const ReleaseExplainComponentCommandsSchema = z.strictObject({
  gates: z.record(z.string().min(1), ReleaseGateCommandSchema),
  builds: z.record(z.string().min(1), ReleaseBuildCommandSchema),
});

const ReleaseExplainEnvironmentNamesSchema = z.strictObject({
  required: z.array(z.string().min(1)),
  ports: z.array(z.string().min(1)),
  database: z.array(z.string().min(1)),
});

const ReleaseExplainMigrationsSchema = z.strictObject({
  engine: z.string().min(1),
  root: z.string().min(1),
  lockFile: z.string().min(1).optional(),
  squashedMigrations: z.array(z.string().min(1)).optional(),
});

/**
 * Producer schema for `devkit-release explain --json` (`release-explain/v1`).
 *
 * Canonical sections (`roles`, `components`, `universalGates`, `universalProbes`, `commands`,
 * `componentCommands`, `processes`, `probes`, `routes`, `environmentNames`, `migrations`,
 * `trafficSwitching`, `nodeFacts`, `executionCapability`) are validated strictly while top-level
 * project passthrough keys remain preserved for existing readers.
 */
export const ReleaseExplainSchema = z.looseObject({
  schema: z.literal(RELEASE_EXPLAIN_SCHEMA),
  id: z.string().min(1),
  branch: z.string().min(1),
  environment: z.string().min(1).nullable(),
  deploymentId: z.string().min(1).nullable(),
  buildMode: BuildModeSchema,
  buildSite: BuildSiteSchema,
  roles: z.array(ReleaseExplainRoleSchema),
  components: z.array(ReleaseExplainComponentSchema),
  universalGates: z.array(z.string().min(1)),
  universalProbes: z.array(z.string().min(1)),
  commands: ReleaseExplainCommandsSchema,
  componentCommands: ReleaseExplainComponentCommandsSchema.optional(),
  processes: z.array(ReleaseProcessSchema),
  probes: z.array(ReleaseExplainProbeSchema),
  routes: z.array(ReleaseExplainRouteSchema),
  environmentNames: ReleaseExplainEnvironmentNamesSchema.optional(),
  migrations: ReleaseExplainMigrationsSchema.optional(),
  trafficSwitching: TrafficSwitchingExplanationSchema.optional(),
  nodeFacts: ExplainedNodeFactsSchema,
  executionCapability: ExecutionCapabilitySchema.optional(),
});
export type ReleaseExplain = z.infer<typeof ReleaseExplainSchema>;

const TolerantCommandSchema = z.looseObject({
  executable: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string().min(1).optional(),
  phase: z.enum(['prepare', 'validate']).optional(),
  dependsOn: z.array(z.string().min(1)).optional(),
  execution: z.enum(['source', 'target']).optional(),
  reads: z.array(z.string().min(1)).optional(),
  deferrable: z.boolean().optional(),
  retiredHandoff: z.enum(['inherit', 'omit']).optional(),
  buildResourceLimits: z.looseObject({}).optional(),
});

const TolerantNodeFactsSchema = z.union([
  z.looseObject({
    resolvedOn: z.literal('node'),
    fields: z.array(z.string().min(1)),
    ask: z.string().min(1),
  }),
  z.looseObject({
    schema: z.literal('deployment-facts-read/v1'),
    node: z.string().min(1),
    deploymentRoot: z.string().min(1),
    appsRoot: z.string().min(1),
    facts: z.looseObject({
      repositoryRoot: z.string().min(1),
      environmentFile: z.string().min(1),
      runtimeRoot: z.string().min(1).optional(),
      productReleaseRegistryFile: z.string().min(1),
    }),
  }),
]);

const TolerantTrafficSwitchingSchema = z.looseObject({
  strategy: z.enum(['disruptive', 'zero-downtime']),
  node: z.looseObject({
    status: z.enum(['not-asked', 'answering', 'unavailable']),
  }),
  routes: z.array(
    z.looseObject({
      route: z.string().min(1),
      process: z.string().min(1),
      service: z.string().min(1),
      throughSwitch: z.boolean().nullable(),
    }),
  ),
  roles: z.array(
    z.looseObject({
      process: z.string().min(1),
      singleInstance: z.boolean(),
      mode: z.enum(['overlap', 'pause', 'unrouted']),
      maxPauseMs: z.number().int().positive().optional(),
    }),
  ),
  release: TrafficSwitchingExplanationSchema.shape.release,
  refusal: z.looseObject({ code: z.string().min(1), detail: z.string() }).nullable(),
});

/**
 * Forward-compatible tolerant reader for `release-explain/v1` documents.
 *
 * Accepts additive fields introduced by future DevKit patches at the top level or inside any
 * nested section while still rejecting wrong schema versions or malformed core fields.
 */
export const ReleaseExplainReaderSchema = z.looseObject({
  schema: z.literal(RELEASE_EXPLAIN_SCHEMA),
  id: z.string().min(1),
  branch: z.string().min(1),
  environment: z.string().min(1).nullable(),
  deploymentId: z.string().min(1).nullable(),
  buildMode: z.string().min(1),
  buildSite: z.string().min(1),
  roles: z.array(z.looseObject(ReleaseExplainRoleSchema.shape)),
  components: z.array(z.looseObject(ReleaseExplainComponentSchema.shape)),
  universalGates: z.array(z.string().min(1)),
  universalProbes: z.array(z.string().min(1)),
  commands: z.looseObject({
    gates: TolerantCommandSchema,
    install: TolerantCommandSchema,
    sourceInstall: TolerantCommandSchema.optional(),
    generate: TolerantCommandSchema.optional(),
    build: TolerantCommandSchema,
    postBuild: TolerantCommandSchema.optional(),
    preflight: TolerantCommandSchema.optional(),
  }),
  componentCommands: z
    .looseObject({
      gates: z.record(z.string().min(1), TolerantCommandSchema),
      builds: z.record(z.string().min(1), TolerantCommandSchema),
    })
    .optional(),
  processes: z.array(
    z.looseObject({
      name: z.string().min(1),
      cwd: z.string().min(1),
      executable: z.string().min(1),
      outputs: z.array(z.string().min(1)),
      portEnv: z.array(z.string().min(1)).default([]),
    }),
  ),
  probes: z.array(ReleaseExplainProbeSchema),
  routes: z.array(
    z.looseObject({
      id: z.string().min(1),
      targetId: z.string().min(1),
      pathPrefix: z.string().min(1),
      exposure: RouteExposureSchema.nullable(),
      tls: z.looseObject({ owner: z.string().min(1) }),
      logging: z.looseObject({ owner: z.string().min(1) }).optional(),
    }),
  ),
  environmentNames: z
    .looseObject({
      required: z.array(z.string().min(1)),
      ports: z.array(z.string().min(1)),
      database: z.array(z.string().min(1)),
    })
    .optional(),
  migrations: z
    .looseObject({
      engine: z.string().min(1),
      root: z.string().min(1),
      lockFile: z.string().min(1).optional(),
      squashedMigrations: z.array(z.string().min(1)).optional(),
    })
    .optional(),
  trafficSwitching: TolerantTrafficSwitchingSchema.optional(),
  nodeFacts: TolerantNodeFactsSchema,
  executionCapability: z.looseObject({ schema: z.string().min(1) }).optional(),
});
export type ReleaseExplainReader = z.infer<typeof ReleaseExplainReaderSchema>;

/** Parse a `release-explain/v1` JSON string or object through the forward-compatible reader schema. */
export function parseReleaseExplain(input: unknown): ReleaseExplainReader {
  const value = typeof input === 'string' ? JSON.parse(input) : input;
  return ReleaseExplainReaderSchema.parse(value);
}
