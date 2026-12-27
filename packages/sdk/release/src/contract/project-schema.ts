import { z } from 'zod';
import { AbsolutePathSchema, absolutePath } from '../../../src/absolute-path.ts';
import {
  ReleaseAvailabilityPolicySchema,
  TargetBindingStrategySchema,
} from '../../../src/release-availability.ts';
import { BuildBoundSchema } from '../build/build-bounds.ts';
import { BuildDataDeclarationSchema } from '../build/build-data.ts';
import { BuildModeSchema, BuildSiteSchema } from '../build/build-mode.ts';
import { EpochsDeclarationSchema } from '../epochs/baseline-contract.ts';
import { ProjectSurfaceRequirementSchema } from '../node/update/surface.ts';
import { ProductReleaseDeclarationSchema } from '../product/product-release-contract.ts';
import { CapacityRetentionPolicySchema } from '../release/capacity-retention-contract.ts';
import { ListenAddressSchema } from '../traffic-switch/node-layout.ts';
import type {
  ReleaseBuildInputProvider,
  ReleaseContentCapability,
  ReleaseHostRequirement,
  ReleaseProbe,
  ReleaseProcessSupervisor,
  ReleaseRuntimeAdapter,
} from './adapters.ts';
import { ReleaseCommandSchema } from './command-schema.ts';
import { ReleaseBuildCommandSchema, ReleaseGateCommandSchema } from './commands.ts';
import type { ReleaseDatabaseCapability } from './database-adapters.ts';
import {
  DeploymentReaderSchema,
  WebServerTraversalScopeSchema,
} from './deployment-readers.ts';
import { ManagedApplicationRuntimeDeclarationSchema } from './managed-application-runtime.ts';
import { NodeDirectoryGrantsSchema } from './node-directories.ts';
import { NodeRuntimeLauncherSchema } from './node-runtime-launcher.ts';
import { NodeSocketGrantsSchema } from './node-sockets.ts';
import {
  ProjectIdSchema,
  ReleaseDeploymentDeclarationSchema,
  ReleaseObservationDeclarationSchema,
} from './observation.ts';
import { RelativePathSchema } from './paths.ts';
import {
  mixedScopedAndBarePortVariables,
  PortVariableKeySchema,
  reservedPortVariableKeys,
} from './port-variable.ts';
import { KebabIdentifierSchema } from './primitives.ts';
import {
  ReleaseBuildCacheSchema,
  ReleaseGateCacheSchema,
  ReleasePrepareCacheSchema,
  RuntimeErrorSignalsSchema,
} from './project-cache-schema.ts';
import {
  hasFunction,
  isBuildInputProvider,
  isContentCapability,
  isDatabaseCapability,
  isProcessSupervisor,
  isReleaseProbe,
  isRuntimeAdapter,
} from './project-capability-guards.ts';
import { ReleaseProcessSchema } from './release-process.ts';
import { ProductionRuntimeManifestDeclarationSchema } from './runtime-manifest.ts';

/** Whether an ssh agent may authenticate DevKit to the release host (`transports/target-ssh.ts`). */
export const SshAgentPolicySchema = z.enum(['none', 'allowed']);

export const ReleaseProjectBaseSchema = z.strictObject({
  id: ProjectIdSchema,
  productRelease: ProductReleaseDeclarationSchema.optional(),
  /**
   * Explicit reason why this project omits `productRelease` (unversioned deployment).
   * Cannot be declared alongside `productRelease`.
   */
  productReleaseNotApplicable: z.string().trim().min(1).optional(),
  /** Evidence-only identity for observation consumers; never a release decision input. */
  observation: ReleaseObservationDeclarationSchema.optional(),
  /** Logs the node does not own and the numbers script of this project's observation epochs. */
  epochs: EpochsDeclarationSchema.optional(),
  /** Deployment-owned desired runtime state, sealed into each immutable release. */
  runtimeManifest: ProductionRuntimeManifestDeclarationSchema.optional(),
  /** One single-process application bound to the normal release/runtime graph. */
  managedApplicationRuntime: ManagedApplicationRuntimeDeclarationSchema.optional(),
  /**
   * Build-time per-role component ownership for managed applications whose roles own distinct
   * selective components instead of the single application-wide preset. Stays on the release
   * project and never enters the sealed runtime passport.
   */
  managedApplicationComponents: z
    .strictObject({
      model: z.literal('per-role'),
      roles: z
        .array(
          z.strictObject({
            id: ProjectIdSchema,
            gates: z.array(ProjectIdSchema),
          }),
        )
        .min(1),
    })
    .optional(),
  /**
   * The name of this deployment: `deploymentId × environment`, completing
   * `project.id` into the key every node-owned resource is filed under.
   * Independent of whether observation records anything.
   */
  deployment: ReleaseDeploymentDeclarationSchema.optional(),
  /**
   * Names the repository needs, without their values. The rule is the border
   * this program uses everywhere: a field you cannot fill in without knowing
   * where the code runs is a binding, so the repository declares the name and
   * the node supplies what goes in it.
   */
  /**
   * Whether this project's build may be transferred — a mode, not a grade.
   *
   * `build-in-place` is where everything is today and stays the default. A
   * project that must see a database to pre-render its pages cannot be talked
   * into portability, and it loses nothing the node offers by saying so: the
   * node simply never pretends it built something transferable when it did
   * not. A deployment may name a different mode than its project, because the
   * same source is portable on one machine and not on another.
   */
  buildMode: BuildModeSchema.default('build-in-place'),
  /** Which machine builds: the node that serves, or the one that runs the deploy. */
  buildSite: BuildSiteSchema.default('node'),
  /**
   * The data this build reads — the third category of input.
   *
   * Neither code nor a value of place: a body of bytes the build consumes,
   * declared here so the node can pin it by digest and put that digest into
   * the release identity along with every other declared input. Undeclared
   * data is refused exactly like an undeclared environment name.
   */
  buildData: z.array(BuildDataDeclarationSchema).default([]),
  /**
   * The bounds this project's build asks the node to impose.
   *
   * Only a hermetic project may name them, and only from the vocabulary this
   * program can actually enforce: a bound is imposed by denying the input, so
   * a declaration that cannot be denied would be a promise instead of a
   * mechanism. Naming none is allowed and honest — the verdict then prints
   * that class as unbounded for this project.
   */
  buildBounds: z.array(BuildBoundSchema).optional(),
  environmentNames: z
    .strictObject({
      required: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)).default([]),
      /**
       * The names the node fills with the ports it reserved for this deployment.
       *
       * A list, because a role is the unit that listens and an application has
       * more than one: two HTTP roles hold two ports on one deployment, and a
       * queue or a scheduler holds none and is complete without one. A single
       * name could only ever describe an application with exactly one
       * listener, which made the second role of every real application either
       * unreserved or somebody else's problem.
       */
      ports: z
        .array(PortVariableKeySchema)
        .default([])
        .refine(
          (names) => new Set(names).size === names.length,
          'each port name is declared once: two roles cannot share one name and expect two ports',
        )
        .refine(
          (names) => mixedScopedAndBarePortVariables(names).length === 0,
          'a port variable cannot be declared both unscoped and target-scoped in the same project',
        )
        .superRefine((names, context) => {
          const reserved = reservedPortVariableKeys(names);
          if (reserved.length > 0)
            context.addIssue({
              code: 'custom',
              message: `port-name-reserved: ${reserved.join(', ')} ${reserved.length === 1 ? 'is' : 'are'} under a target name DevKit keeps for itself (devkit-standby, stitchdevkit, stitchwire, devkitbuild); rename the target`,
            });
        }),
      /**
       * The names the node fills with the database it issued this deployment.
       *
       * The last thing three placements of one project still shared. Port,
       * runtime root and state root were separated; the database was not, so
       * a gate run that writes wrote into live data and a preview that
       * migrated migrated the live schema. Nothing crashed — everything else
       * had been separated, so the one remaining collision did not look like
       * one, and the divergence showed up in the data.
       *
       * Declared as names for the same reason ports are: the repository says
       * what it reads, the node decides the value, and a name nobody declared
       * cannot be filled.
       */
      database: z
        .array(z.string().regex(/^[A-Z][A-Z0-9_]*$/))
        .default([])
        .refine(
          (names) => new Set(names).size === names.length,
          'each database name is declared once',
        ),
    })
    .optional(),
  /**
   * The node surface this project was written against. Compared before any
   * runtime mutation; an absent declaration is a refusal, never an assumption.
   */
  nodeSurface: ProjectSurfaceRequirementSchema.optional(),
  /** Opt-in host aggregation. The file is trusted project configuration, never CLI input. */
  hostApps: z
    .strictObject({
      enabled: z.literal(true),
    })
    .optional(),
  availabilityMeasurement: ReleaseAvailabilityPolicySchema.optional(),
  /**
   * Explicit reason why this project omits `availabilityMeasurement`.
   * Cannot be declared alongside `availabilityMeasurement` or `zero-downtime`.
   */
  availabilityMeasurementNotApplicable: z.string().trim().min(1).optional(),
  branch: z.string().min(1),
  /**
   * The SSH alias the release machine reaches the node by. It is the release machine's fact, from
   * its deployment binding (`devkit release bind`), never the repository's; on the node itself a
   * project carries none, because nothing there reaches the node over SSH.
   */
  sshHost: z.string().min(1).optional(),
  /**
   * Whether an ssh agent may authenticate DevKit to `sshHost`. `'none'` adds `IdentityAgent=none`,
   * so a release never depends on, or lends itself to, whoever has an agent connected to the
   * machine. The machine's `Host` entry for `sshHost` must then name the key, with `IdentityFile`
   * and `IdentitiesOnly yes`: without them ssh offers the account's default `~/.ssh/id_*`
   * instead. The key's path is the machine's fact and stays in that entry, never here. A hop the
   * entry names (`ProxyJump`, `ProxyCommand`) is entered with the hop's own `Host` options, so it
   * needs its own `IdentityFile` and `IdentityAgent none`. Absent means `'allowed'`. Forwarding
   * the agent to the host is refused either way (`transports/target-ssh.ts`).
   */
  sshAgent: SshAgentPolicySchema.optional(),
  /** The hosted workflow the `--actions` transport dispatches; a project that releases from the node declares none. */
  githubWorkflow: z.string().min(1).optional(),
  /*
   * The release's GitHub reflection: a watcher workflow this project's
   * deploys dispatch fire-and-forget, and the environment its Deployments
   * timeline lives under. Absent means no mirror — a release is never
   * blocked, slowed or failed by its reflection either way.
   */
  mirror: z
    .strictObject({
      repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
      workflow: z.string().min(1),
      environment: z.string().min(1),
      /**
       * Removed, and kept declared only to refuse it by name.
       *
       * There was one protocol worth having and one kept readable while
       * consumers moved. Once the second is gone the first is not a choice,
       * and an enum with one member reads like a decision nobody makes.
       * Deleting the key outright would have been worse than keeping it: this
       * object does not reject unknown keys, so a consumer that still
       * declared `v1` would have had its declaration silently ignored and
       * silently upgraded — the exact failure the removal exists to prevent.
       * Declared as always-absent, a leftover is refused and told what it
       * means.
       */
      protocol: z
        .undefined({
          error:
            'mirror.protocol was removed together with watcher protocol v1. Delete the field: invocation correlation is now the only protocol, and it is no longer optional.',
        })
        .optional(),
    })
    .optional(),
  repositoryRoot: AbsolutePathSchema,
  /**
   * Declared by a project that already owns a path, issued by the node when
   * it is not. It stopped being required so that a node can own it — and it
   * stayed permitted so that six live consumers do not have to move a byte.
   */
  runtimeRoot: AbsolutePathSchema.optional(),
  /**
   * The accounts besides the deployment's units that read its releases (see
   * `DeploymentReaderSchema`): a node fact, the node's web server for a deployment whose files it
   * serves (`bindReleaseProject`). A repository never states it.
   */
  deploymentReaders: z.array(DeploymentReaderSchema).default([]),
  /**
   * Repository declaration asking the node's web server (`node.webServer`) to traverse (`--x`)
   * `<runtimeRoot>` (`'runtime-root'`) or `<runtimeRoot>` and `<runtimeRoot>/state` (`'state'`)
   * for applications without a `static` target that expose host-owned static files or Unix sockets.
   */
  webServerTraversal: WebServerTraversalScopeSchema.optional(),
  environmentFile: AbsolutePathSchema,
  environmentLink: RelativePathSchema,
  verificationReportFile: RelativePathSchema,
  attemptReportFile: RelativePathSchema,
  bootstrapSeedMarkerFile: RelativePathSchema,
  stateDirectories: z.array(RelativePathSchema).min(1),
  retainedReleases: z.number().int().min(1).max(10),
  retention: CapacityRetentionPolicySchema.optional(),
  lockWaitSeconds: z.number().int().min(1).max(3600),
  runtime: z.custom<ReleaseRuntimeAdapter>(isRuntimeAdapter, {
    error: 'runtime adapter is invalid',
  }),
  processSupervisor: z.custom<ReleaseProcessSupervisor>(isProcessSupervisor, {
    error: 'process supervisor is invalid',
  }),
  /**
   * What the node this release runs on offers, by capability.
   *
   * Written by the release, never by a consumer: the whole point of a
   * capability is that the project names it and the node resolves it, so a
   * declaration that carried paths here would be the project granting itself
   * write access again.
   *
   * It lives on the project rather than travelling as an argument because it
   * was an argument, and eight call sites could each forget it. Two did. A
   * unit rendered inside the activate stage and a manifest published after
   * verification both dropped the grant, and dropping it produced the message
   * that says the node offers nothing — so a correctly declared capability on
   * a correctly configured node refused every release of that application,
   * and the evidence pointed at the node. Every renderer now reads the one
   * field on the project it already holds; there is no argument left to drop.
   */
  nodeSocketGrants: NodeSocketGrantsSchema.optional(),
  /** Removed in 0.239.1 and kept declared only to refuse it by name. */
  nodeWorkerCallerGrant: z
    .undefined({
      error:
        'nodeWorkerCallerGrant was removed in 0.239.1 together with the node-worker-caller capability. A managed application no longer calls the controller: it serves a Wire service and the controller calls it. Delete the field.',
    })
    .optional(),
  /** The node's answer for declared directory capabilities; see `node-directories`. */
  nodeDirectoryGrants: NodeDirectoryGrantsSchema.optional(),
  nodeRuntimeLauncher: NodeRuntimeLauncherSchema.optional(),
  /** Loopback `listen` address from the node's setting `traffic-switch`, resolved by the engine. */
  nodeTrafficSwitchAddress: ListenAddressSchema.optional(),
  /** Where each listening role is reached, by its target id; resolved by the engine. */
  nodeRoleAddresses: z
    .record(
      KebabIdentifierSchema,
      z.strictObject({ local: z.string(), public: z.string().optional() }),
    )
    .optional(),
  processActivation: z
    .strictObject({
      targetBindingStrategy: TargetBindingStrategySchema.default('disruptive'),
      /** What verification does with a process carrying names its generation did not declare. */
      undeclaredEnvironment: z.enum(['warn', 'refuse']).optional(),
    })
    .default({ targetBindingStrategy: 'disruptive' }),
  commands: z.strictObject({
    gates: ReleaseCommandSchema,
    install: ReleaseCommandSchema,
    /** The install a source gate bench runs, when it needs more than the production install. */
    sourceInstall: ReleaseCommandSchema.optional(),
    generate: ReleaseCommandSchema.optional(),
    build: ReleaseCommandSchema,
    /**
     * Optional verification command executed in `releases/<sha>` after built outputs are
     * transferred and the transient `build-workspace` has been cleared (skipped on artifact
     * adoption and zero-build selective plans). On selective releases, bound reused outputs are
     * not copied into `releases/<sha>`, so multi-component `postBuild` commands should inspect
     * only outputs present or built in `releases/<sha>`.
     */
    postBuild: ReleaseCommandSchema.optional(),
    preflight: ReleaseCommandSchema.optional(),
  }),
  componentCommands: z
    .strictObject({
      gates: z.record(z.string().regex(/^[a-z0-9-]+$/), ReleaseGateCommandSchema),
      builds: z.record(z.string().regex(/^[a-z0-9-]+$/), ReleaseBuildCommandSchema),
    })
    .optional(),
  buildCaches: z.array(ReleaseBuildCacheSchema).default([]),
  buildInputs: z
    .array(
      z.custom<ReleaseBuildInputProvider>(isBuildInputProvider, {
        error: 'build input provider is invalid',
      }),
    )
    .default([]),
  content: z
    .custom<ReleaseContentCapability>(isContentCapability, {
      error: 'content capability is invalid',
    })
    .optional(),
  prepareCache: ReleasePrepareCacheSchema.optional(),
  gateCaches: z.array(ReleaseGateCacheSchema).default([]),
  /*
   * The owner's working clone on the production host. After a successful
   * committed activation the engine fast-forwards it to the activated sha,
   * so the folder a human opens always shows the code production runs. It
   * is never touched when dirty — its workspace revision has not been captured yet.
   */
  workspace: z
    .strictObject({
      path: absolutePath('workspace path must be absolute'),
    })
    .optional(),
  candidate: z.strictObject({
    ttlSeconds: z.number().int().min(60).max(604800),
    identityFiles: z.array(RelativePathSchema).min(1),
  }),
  hostRequirements: z
    .array(
      z.custom<ReleaseHostRequirement>(
        (value) =>
          typeof value === 'object' &&
          value !== null &&
          typeof Reflect.get(value, 'id') === 'string' &&
          (Reflect.get(value, 'requirement') === 'required' ||
            Reflect.get(value, 'requirement') === 'optional') &&
          typeof Reflect.get(value, 'remediation') === 'string' &&
          (Reflect.get(value, 'prepare') === undefined ||
            hasFunction(value, 'prepare')) &&
          hasFunction(value, 'check'),
        { error: 'host requirement is invalid' },
      ),
    )
    .default([]),
  impact: z
    .strictObject({
      ignoredPaths: z.array(z.string().min(1)).min(1),
    })
    .optional(),
  database: z
    .custom<ReleaseDatabaseCapability>(isDatabaseCapability, {
      error: 'database capability is invalid',
    })
    .optional(),
  /**
   * Where this project's migrations live, when it declares them as bytes.
   *
   * The node reads the root; it never executes a caller's command. A project
   * that brings its own database adapter keeps doing exactly that — this is
   * the declaration-shaped path to the same stage, not a second one.
   */
  migrations: z
    .strictObject({
      engine: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
      root: z.string().min(1),
      lockFile: z.string().min(1).optional(),
    })
    .optional(),
  /**
   * How this project takes a restore point, when it wants one.
   *
   * The engine owns the only moment data is at irreversible risk — the stage
   * where migrations are applied — and the place a snapshot belongs, beside
   * the releases it is retained with. It does not own the *how*: it cannot
   * know whether the database is Postgres, MySQL or something else, and a
   * `pg_dump` in here would be the same boundary violation the adapter
   * contract already refuses.
   *
   * So the split is by who knows the answer. When the snapshot must exist and
   * whether the release may continue without it: the engine. What command
   * takes it: the project. Undeclared, nothing is taken and the behaviour is
   * exactly what it was.
   *
   * A consumer that built this outside the release had a snapshot taken by a
   * timer — six hours old and an instant before `ALTER TABLE` cost the same
   * and protect differently.
   */
  restorePoint: ReleaseCommandSchema.optional(),
  runtimeErrorSignals: RuntimeErrorSignalsSchema,
  /** Empty only under the static supervisor, whose release is files and runs nothing. */
  processes: z.array(ReleaseProcessSchema),
  probes: z.array(
    z.custom<ReleaseProbe>(isReleaseProbe, {
      error: 'release probe is invalid',
    }),
  ),
  recovery: z.strictObject({
    verificationFailure: z.strictObject({
      withoutDatabaseChanges: z.enum(['rollback', 'manual']),
      withDatabaseChanges: z.enum(['rollback', 'manual']),
    }),
  }),
});

/**
 * The runtime root, once something has resolved it.
 *
 * The field is optional because the node may issue it, and every consumer of a
 * project past that point needs the resolved value rather than the declaration.
 * Throwing here — instead of defaulting — keeps the ordering honest: a caller
 * that reaches for the root before the node has bound it hears about it by name
 * rather than releasing into a path nobody chose.
 */
/**
 * The processes whose standard error goes wherever their standard output goes.
 *
 * A revision-bound systemd unit points both streams at the process's combined
 * file, so for those processes `logs.error` is a path nothing writes. Everyone
 * who reads a log has to agree on that — the validation that refuses error-log
 * patterns for them, and the gate that evaluates the patterns — so the answer
 * is computed once here rather than restated at each reader.
 */
export function mergedStandardErrorProcesses(project: {
  processSupervisor: {
    runtimeBindings?: {
      kind: string;
      processes: Readonly<Record<string, { boot?: unknown }>>;
    };
  };
}): string[] {
  const bindings = project.processSupervisor.runtimeBindings;
  if (bindings?.kind !== 'systemd') return [];
  return Object.entries(bindings.processes)
    .filter(([, binding]) => binding.boot !== undefined)
    .map(([name]) => name)
    .sort();
}

export function releaseRuntimeRoot(project: { runtimeRoot?: string }): string {
  if (!project.runtimeRoot) {
    throw new Error(
      'release-runtime-root-unresolved: this project declares no runtimeRoot, so the node must issue one before the release uses it',
    );
  }
  return project.runtimeRoot;
}
