import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import {
  type DeclaredBootProbe,
  DeclaredBootProbeSchema,
} from '../contract/boot-probe.ts';
import { WebServerTraversalScopeSchema } from '../contract/deployment-readers.ts';
import { ManagedApplicationShutdownBudgetSchema } from '../contract/managed-application-runtime.ts';
import { ManagedLogLifecycleSchema } from '../contract/managed-log-lifecycle.ts';
import { NodeDirectoryCapabilitySchema } from '../contract/node-directories.ts';
import { NodeSocketCapabilitySchema } from '../contract/node-sockets.ts';
import {
  CanonicalRelativePosixPathSchema,
  RelativePathSchema,
} from '../contract/paths.ts';
import {
  EnvironmentNameSchema,
  KebabIdentifierSchema,
  LeadingAlnumIdentifierSchema,
  PackageScriptSchema,
  ServiceUnitSchema,
} from '../contract/primitives.ts';
import { CanonicalProcessLogsSchema } from '../contract/release-process.ts';
import { DeploymentRouteRoleSchema } from '../contract/routing.ts';
import { RuntimeResourceBudgetSchema } from '../contract/runtime-manifest.ts';
import { SingleInstanceSchema } from '../contract/single-instance.ts';
import {
  DEFAULT_SYSTEMD_START_LIMIT,
  SystemdHandshakeSchema,
  SystemdManagedPolicySchema,
} from '../contract/systemd-policy.ts';
import { ManagedWireServiceSchema } from '../node/service/managed-application-wire-service.ts';
import { ApplicationRoleSchema, ExclusiveResourceSchema } from './application-role.ts';
import { ManagedApplicationPartSchema } from './managed-application-parts.ts';
import { validateManagedApplicationDeclaration } from './managed-application-release-validation.ts';
import {
  ManagedApplicationResourceLimitsSchema,
  ManagedApplicationUniversalGateSchema,
  ManagedGateOverridesSchema,
} from './managed-application-universal-gates.ts';

/*
 * Of a managed unit's policy, two fields have exactly one permitted value and the rest were the
 * same in every managed application measured; `killMode: 'mixed'` lets the application drain
 * work its children are doing.
 */
const DEFAULT_MANAGED_APPLICATION_POLICY = {
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 128,
  oomPolicy: 'stop',
  killMode: 'mixed',
  restart: { condition: 'on-failure', delayMs: 5_000 },
  startLimit: DEFAULT_SYSTEMD_START_LIMIT,
} satisfies z.output<typeof SystemdManagedPolicySchema>;

/**
 * A declared policy names what it changes, and what it leaves out is the default. Relaxing one
 * isolation setting once meant writing the whole policy, six defaults copied into a declaration
 * where they stay when the defaults move. A top-level field given replaces that field whole.
 */
const ManagedApplicationPolicySchema = SystemdManagedPolicySchema.partial()
  .transform(
    (declared): z.output<typeof SystemdManagedPolicySchema> => ({
      ...DEFAULT_MANAGED_APPLICATION_POLICY,
      ...declared,
    }),
  )
  .default(DEFAULT_MANAGED_APPLICATION_POLICY);

const DEFAULT_MANAGED_APPLICATION_SHUTDOWN = {
  gracePeriodMs: 30_000,
  forceTimeoutMs: 5_000,
} satisfies z.output<typeof ManagedApplicationShutdownBudgetSchema>;

export const DEFAULT_SYSTEMD_FALLBACK_BOOT_PROBE: DeclaredBootProbe = {
  kind: 'application-state',
  timeoutMs: 5_000,
};

export const DEFAULT_SYSTEMD_PROCESS_BOOT_PROBE: DeclaredBootProbe = {
  kind: 'process',
  timeoutMs: 5_000,
};

export const ManagedApplicationReleaseDeclarationSchema = z
  .strictObject({
    schema: z
      .literal('managed-application-release/v1')
      .default('managed-application-release/v1'),
    id: KebabIdentifierSchema,
    packageRoot: RelativePathSchema.default('.'),
    /** May be omitted when `roles` are declared (defaults to the primary role's entrypoint). */
    entrypoint: RelativePathSchema.optional(),
    /** May be omitted when every declared role supplies its own `inputs`. */
    inputs: z.array(z.string().min(1)).min(1).optional(),
    databaseInputs: z.array(z.string().min(1)).default([]),
    /** May be omitted when every declared role supplies its own `outputs`. */
    outputs: z.array(RelativePathSchema).min(1).optional(),
    /**
     * Output-nested writable subtrees for the single-role shorthand (for example `.next/cache`).
     * Multi-role declarations place `runtimeStatePaths` on each owning role instead.
     */
    runtimeStatePaths: z.array(CanonicalRelativePosixPathSchema).optional(),
    /**
     * The parts no process runs, each a component of its own (a static bundle, a library), and the
     * parts whose change selects the application's own component too.
     */
    parts: z.array(ManagedApplicationPartSchema).optional(),
    dependencies: z.array(KebabIdentifierSchema).optional(),
    scripts: z.strictObject({
      check: PackageScriptSchema,
      test: PackageScriptSchema,
      lifecycle: PackageScriptSchema.optional(),
      build: PackageScriptSchema.optional(),
    }),
    /** Additional repository-wide gates that always run regardless of selective component impact. */
    universalGates: z.array(ManagedApplicationUniversalGateSchema).optional(),
    /** Order and resource overrides for existing application, role and part gates. */
    gateOverrides: ManagedGateOverridesSchema.optional(),
    /**
     * Explicit universal probe ids when selective probe ownership is enabled.
     * Absent keeps every probe universal (default).
     */
    universalProbes: z.array(KebabIdentifierSchema).min(1).optional(),
    /**
     * What the application's own gates and builds need, measured by whoever owns
     * them. Without it every managed application is admitted against the node's
     * default class, which is sized for the heaviest build the node allows.
     */
    resourceLimits: ManagedApplicationResourceLimitsSchema.optional(),
    /** Where check, lifecycle and test run; see the runtime declaration. */
    gateExecution: z.enum(['source', 'target']).optional(),
    runtime: z
      .strictObject({
        unit: ServiceUnitSchema.optional(),
        /** Explicit absolute launcher; defaults to `<nodeStateRoot>/runtimes/` Bun when omitted. */
        launcher: z.string().startsWith('/').optional(),
        /** Arguments passed to `launcher` before the entrypoint (for example `['--bun']`). */
        launcherArgs: z
          .array(z.string().refine((value) => !/[\0\r\n]/.test(value)))
          .max(256)
          .optional(),
        args: z.array(z.string()).default([]),
        user: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/),
        /** OS group the managed units run under; defaults to `user` when omitted. */
        group: z
          .string()
          .regex(/^[A-Za-z_][A-Za-z0-9_-]*$/)
          .optional(),
        policy: ManagedApplicationPolicySchema,
        logLifecycle: ManagedLogLifecycleSchema.optional(),
        /**
         * Node-owned sockets this application is allowed to reach.
         *
         * A managed unit is sandboxed: everything outside its state root is
         * read-only, and connecting to a unix socket needs write access to
         * its inode. A capability is the ask — never a path, because a path in
         * a project's declaration is a project granting itself write access
         * wherever it likes. The node resolves the name, and the resulting
         * `ReadWritePaths` entry is part of the unit's digest.
         */
        nodeSockets: z.array(NodeSocketCapabilitySchema).default([]),
        /** Node-owned directories this application writes, by capability; never a path. */
        nodeDirectories: z.array(NodeDirectoryCapabilitySchema).default([]),
        /**
         * Ask the node's web server (`node.webServer`) to traverse (`--x` POSIX ACL)
         * `<runtimeRoot>` (`'runtime-root'`) or `<runtimeRoot>` and `<runtimeRoot>/state` (`'state'`)
         * for host-owned ingress (static downloads or Unix sockets) without a `static` target.
         */
        webServerTraversal: WebServerTraversalScopeSchema.optional(),
        /**
         * Wire services this application serves; the node declares each once the application listens and
         * withdraws it when the unit stops. See `ManagedWireServiceSchema`.
         */
        wireServices: z.array(ManagedWireServiceSchema).max(8).default([]),
        probe: DeclaredBootProbeSchema.optional(),
        /** The single-role shorthand's handshake; an application of several roles declares it on each. */
        handshake: SystemdHandshakeSchema.optional(),
      })
      .transform((runtime) => ({
        ...runtime,
        group: runtime.group ?? runtime.user,
      })),
    resourceBudget: RuntimeResourceBudgetSchema,
    /**
     * The external resource this application alone may hold, such as a bot's polling session. An
     * application of several roles declares it on the role that holds it.
     */
    exclusive: ExclusiveResourceSchema.optional(),
    /**
     * Single-instance switching declaration for the single-role shorthand; multi-role applications
     * declare `singleInstance` on each role that cannot run two instances at once.
     */
    singleInstance: SingleInstanceSchema.optional(),
    /**
     * The roles this application runs, when it runs more than one.
     *
     * Empty means one role, described by the fields above — that is what every
     * declaration written before this meant, and nothing about it moves. A
     * declaration that lists roles gets one process, one supervised target, one
     * readiness verdict and one reserved port per role, which is the shape a
     * real application has had all along.
     */
    roles: z.array(ApplicationRoleSchema).default([]),
    stateRootEnvironment: z.array(EnvironmentNameSchema).default([]),
    /** Explicit existing absolute state paths exported as environment variables for application processes. */
    statePathsEnv: z.record(EnvironmentNameSchema, AbsolutePathSchema).optional(),
    /** Custom relative log file paths for the single-role shorthand; multi-role apps declare `logs` on each role. */
    logs: CanonicalProcessLogsSchema.optional(),
    stateExporter: z
      .enum(['stitchkit-application-snapshot/v1', 'stitchkit-managed-server/v1'])
      .optional(),
    shutdown: ManagedApplicationShutdownBudgetSchema.default(
      DEFAULT_MANAGED_APPLICATION_SHUTDOWN,
    ),
    routes: z.array(DeploymentRouteRoleSchema).default([]),
    /**
     * What the release step *is*, declared as bytes rather than as a command.
     *
     * A free list of commands to run before activation would route around what
     * the node already models in typed form — the database capability, the
     * recovery policy that branches on database changes, the preflight it may
     * skip only when impact is proven absent. A command string is executed
     * without any of that being knowable, so this declares the engine, the root
     * the migrations live under and the lock file, and the node reads them.
     *
     * The object is strict on purpose: `command` is not a field, so a free
     * command is refused by the shape of the declaration rather than by a check
     * somebody has to remember to write.
     */
    release: z
      .strictObject({
        migrations: z.strictObject({
          engine: LeadingAlnumIdentifierSchema,
          root: RelativePathSchema,
          lockFile: RelativePathSchema,
        }),
      })
      .optional(),
  })
  .superRefine(validateManagedApplicationDeclaration)
  .transform((value) => {
    const entrypoint = value.entrypoint ?? value.roles[0]?.entrypoint ?? '';
    const inputs = value.inputs ?? [
      ...new Set(value.roles.flatMap((role) => role.inputs ?? [])),
    ];
    const outputs = value.outputs ?? [
      ...new Set(value.roles.flatMap((role) => role.outputs ?? [])),
    ];
    return {
      ...value,
      entrypoint,
      inputs,
      outputs,
    };
  });

export type ManagedApplicationReleaseDeclaration = z.infer<
  typeof ManagedApplicationReleaseDeclarationSchema
>;

export type ManagedApplicationReadinessProbe = Omit<
  ReleaseProbe,
  'id' | 'phase' | 'process'
>;
