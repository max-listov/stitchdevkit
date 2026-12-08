import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import { type ManagedBootProbe, ManagedBootProbeSchema } from '../contract/boot-probe.ts';
import { ManagedApplicationShutdownBudgetSchema } from '../contract/managed-application-runtime.ts';
import { ManagedLogLifecycleSchema } from '../contract/managed-log-lifecycle.ts';
import { NodeDirectoryCapabilitySchema } from '../contract/node-directories.ts';
import { NodeSocketCapabilitySchema } from '../contract/node-sockets.ts';
import { RelativePathSchema } from '../contract/paths.ts';
import { CanonicalProcessLogsSchema } from '../contract/release-process.ts';
import { DeploymentRouteRoleSchema } from '../contract/routing.ts';
import { RuntimeResourceBudgetSchema } from '../contract/runtime-manifest.ts';
import {
  DEFAULT_SYSTEMD_START_LIMIT,
  SystemdManagedPolicySchema,
} from '../contract/systemd-policy.ts';
import {
  ManagedWireServiceSchema,
  managedWireServiceRefusals,
} from '../node/service/managed-application-wire-service.ts';
import {
  ApplicationRoleSchema,
  ExclusiveResourceSchema,
  resolveApplicationRoles,
} from './application-role.ts';
import {
  applicationRoleRefusals,
  exclusiveResourceRefusals,
} from './application-role-validation.ts';
import {
  ManagedApplicationPartSchema,
  managedApplicationPartRefusals,
  partStaticTargetId,
} from './managed-application-parts.ts';
import {
  CanonicalRuntimeStatePathSchema,
  hasPerRoleComponents,
  roleComponentGateIds,
  roleComponentRefusals,
  runtimeStatePathRefusals,
} from './managed-application-role-components.ts';
import {
  ManagedApplicationResourceLimitsSchema,
  ManagedApplicationUniversalGateSchema,
  managedApplicationUniversalGateRefusals,
} from './managed-application-universal-gates.ts';

const IdentifierSchema = z.string().regex(/^[a-z0-9-]+$/);
const EnvironmentNameSchema = z.string().regex(/^[A-Z][A-Z0-9_]*$/);

/**
 * Where the application lives, when the application is the one who knows.
 *
 * Optional on purpose: a deployment that names no root is given one by the node on
 * the canonical release path, and a deployment that names its own has it imported as
 * ownership rather than replaced. Neither case requires an existing deployment
 * to move.
 */
const RuntimeRootDeclarationSchema = z.string().startsWith('/').optional();

const PackageScriptSchema = z.string().regex(/^[a-zA-Z0-9:_-]+$/);

const ResourceBudgetSchema = RuntimeResourceBudgetSchema;

/*
 * Of a managed unit's policy, two fields have exactly one permitted value and the rest were the
 * same in every managed application measured; `killMode: 'mixed'` lets the application drain
 * work its children are doing. A declared policy still replaces this one whole.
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

const DEFAULT_MANAGED_APPLICATION_SHUTDOWN = {
  gracePeriodMs: 30_000,
  forceTimeoutMs: 5_000,
} satisfies z.output<typeof ManagedApplicationShutdownBudgetSchema>;

const FALLBACK_BOOT_PROBE: ManagedBootProbe = {
  kind: 'application-state',
  timeoutMs: 5_000,
};

export const ManagedApplicationReleaseDeclarationSchema = z
  .strictObject({
    schema: z
      .literal('managed-application-release/v1')
      .default('managed-application-release/v1'),
    id: IdentifierSchema,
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
    runtimeStatePaths: z.array(CanonicalRuntimeStatePathSchema).optional(),
    /**
     * The parts no process runs, each a component of its own (a static bundle, a library), and the
     * parts whose change selects the application's own component too.
     */
    parts: z.array(ManagedApplicationPartSchema).optional(),
    dependencies: z.array(IdentifierSchema).optional(),
    scripts: z.strictObject({
      check: PackageScriptSchema,
      test: PackageScriptSchema,
      lifecycle: PackageScriptSchema.optional(),
      build: PackageScriptSchema,
    }),
    /** Additional repository-wide gates that always run regardless of selective component impact. */
    universalGates: z.array(ManagedApplicationUniversalGateSchema).optional(),
    /**
     * Explicit universal probe ids when selective probe ownership is enabled.
     * Absent keeps every probe universal (default).
     */
    universalProbes: z.array(IdentifierSchema).min(1).optional(),
    /**
     * What the application's own gates and builds need, measured by whoever owns
     * them. Without it every managed application is admitted against the node's
     * default class, which is sized for the heaviest build the node allows.
     */
    resourceLimits: ManagedApplicationResourceLimitsSchema.optional(),
    /** Where check, lifecycle and test run; see the runtime declaration. */
    gateExecution: z.enum(['source', 'target']).optional(),
    runtime: z.discriminatedUnion('mode', [
      z.strictObject({
        mode: z.literal('pm2'),
        runtimeRoot: RuntimeRootDeclarationSchema,
        environmentFile: z.string().startsWith('/'),
        wireServices: z.array(ManagedWireServiceSchema).max(8).optional(),
      }),
      z.strictObject({
        mode: z.literal('systemd'),
        runtimeRoot: RuntimeRootDeclarationSchema,
        environmentFile: z.string().startsWith('/'),
        unit: z
          .string()
          .regex(/^[A-Za-z0-9][A-Za-z0-9_.@:-]*\.service$/)
          .optional(),
        launcher: z.string().startsWith('/'),
        /** Arguments passed to `launcher` before the entrypoint (for example `['--bun']`). */
        launcherArgs: z
          .array(z.string().refine((value) => !/[\0\r\n]/.test(value)))
          .max(256)
          .optional(),
        args: z.array(z.string()).default([]),
        user: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/),
        group: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/),
        policy: SystemdManagedPolicySchema.default(DEFAULT_MANAGED_APPLICATION_POLICY),
        logLifecycle: ManagedLogLifecycleSchema.optional(),
        /**
         * Node-owned sockets this application is allowed to reach.
         *
         * A managed unit is sandboxed: everything outside its state root is
         * read-only, and connecting to a unix socket needs write access to
         * its inode. So an application that published product metrics into
         * the node's socket under PM2 went silent the day it became a managed
         * unit, with no field to ask with. A capability is the ask — never a
         * path, because a path in a project's declaration is a project
         * granting itself write access wherever it likes. The node resolves
         * the name, and the resulting `ReadWritePaths` entry is part of the
         * unit's digest.
         */
        nodeSockets: z.array(NodeSocketCapabilitySchema).default([]),
        /** Node-owned directories this application writes, by capability; never a path. */
        nodeDirectories: z.array(NodeDirectoryCapabilitySchema).default([]),
        /**
         * Wire services this application serves; the node declares each once the application listens and
         * withdraws it when the unit stops. See `ManagedWireServiceSchema`.
         */
        wireServices: z.array(ManagedWireServiceSchema).max(8).default([]),
        probe: ManagedBootProbeSchema.optional(),
      }),
    ]),
    resourceBudget: ResourceBudgetSchema,
    /**
     * The external resource this application alone may hold, such as a bot's polling session. An
     * application of several roles declares it on the role that holds it.
     */
    exclusive: ExclusiveResourceSchema.optional(),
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
          engine: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
          root: RelativePathSchema,
          lockFile: RelativePathSchema,
        }),
      })
      .optional(),
  })
  .superRefine((value, context) => {
    const allRolesHaveInputs =
      value.roles.length > 0 && value.roles.every((role) => role.inputs !== undefined);
    const allRolesHaveOutputs =
      value.roles.length > 0 && value.roles.every((role) => role.outputs !== undefined);
    const effectiveEntrypoint = value.entrypoint ?? value.roles[0]?.entrypoint;
    const effectiveInputs =
      value.inputs ??
      (allRolesHaveInputs
        ? [...new Set(value.roles.flatMap((role) => role.inputs ?? []))]
        : undefined);
    const effectiveOutputs =
      value.outputs ??
      (allRolesHaveOutputs
        ? [...new Set(value.roles.flatMap((role) => role.outputs ?? []))]
        : undefined);

    if (effectiveEntrypoint === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['entrypoint'],
        message: 'managed application entrypoint is required when no roles are declared',
      });
    }
    if (effectiveInputs === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['inputs'],
        message:
          'managed application inputs are required unless every role declares its own inputs',
      });
    }
    if (effectiveOutputs === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['outputs'],
        message:
          'managed application outputs are required unless every role declares its own outputs',
      });
    }
    if (value.runtime.mode === 'systemd') {
      if ((value.runtime.unit ?? value.roles[0]?.unit) === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['runtime', 'unit'],
          message:
            'systemd runtime unit is required when the primary role does not declare one',
        });
      }
      if ((value.runtime.probe ?? value.roles[0]?.readiness) === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['runtime', 'probe'],
          message:
            'systemd runtime probe is required when the primary role does not declare readiness',
        });
      }
    }
    if (effectiveEntrypoint === undefined || effectiveOutputs === undefined) return;

    if (new Set(effectiveOutputs).size !== effectiveOutputs.length) {
      context.addIssue({
        code: 'custom',
        path: ['outputs'],
        message: 'managed application outputs must be unique',
      });
    }
    const resolvedRoleIds =
      value.roles.length === 0 ? [value.id] : value.roles.map((role) => role.id);
    const declaredParts = value.parts ?? [];
    for (const refusal of managedApplicationPartRefusals({
      applicationId: value.id,
      applicationOutputs: effectiveOutputs,
      applicationDependencies: value.dependencies ?? [],
      roleIds: resolvedRoleIds,
      parts: declaredParts,
    }))
      context.addIssue({ code: 'custom', path: refusal.path, message: refusal.message });
    for (const refusal of roleComponentRefusals({
      applicationId: value.id,
      roles: value.roles,
      parts: declaredParts,
    }))
      context.addIssue({ code: 'custom', path: refusal.path, message: refusal.message });
    const staticTargetIds = declaredParts
      .filter((part) => part.serving !== undefined)
      .map(partStaticTargetId);
    for (const refusal of applicationRoleRefusals({
      roles: value.roles,
      outputs: effectiveOutputs,
      supervision: value.runtime.mode,
      routeTargetIds: value.routes.map((route) => route.targetId),
      staticTargetIds,
    })) {
      context.addIssue({ code: 'custom', path: refusal.path, message: refusal.message });
    }
    if (value.runtimeStatePaths !== undefined && value.roles.length > 0) {
      context.addIssue({
        code: 'custom',
        path: ['runtimeStatePaths'],
        message:
          'an application of several roles declares runtimeStatePaths on each role that owns them',
      });
    }
    if (value.roles.length === 0 && value.runtimeStatePaths !== undefined) {
      for (const refusal of runtimeStatePathRefusals({
        paths: value.runtimeStatePaths,
        outputs: effectiveOutputs,
        entrypoints: [effectiveEntrypoint],
        issuePath: ['runtimeStatePaths'],
      })) {
        context.addIssue({
          code: 'custom',
          path: refusal.path,
          message: refusal.message,
        });
      }
    }
    if (value.exclusive && value.roles.length > 0)
      context.addIssue({
        code: 'custom',
        path: ['exclusive'],
        message:
          'an application of several roles declares its exclusive resource on the role that holds it',
      });
    const roleIdSet = new Set(value.roles.map((role) => role.id));
    const hasUnknownRoleDependency = value.roles.some((role) =>
      (role.dependsOn ?? []).some((dependencyId) => !roleIdSet.has(dependencyId)),
    );
    if (!hasUnknownRoleDependency) {
      for (const refusal of exclusiveResourceRefusals({
        roles: resolveApplicationRoles({
          applicationId: value.id,
          entrypoint: effectiveEntrypoint,
          roles: value.roles,
          resourceBudget: value.resourceBudget,
          exclusive: value.exclusive,
          runtimeStatePaths: value.runtimeStatePaths,
        }),
        supervision: value.runtime.mode,
      })) {
        context.addIssue({
          code: 'custom',
          path: refusal.path,
          message: refusal.message,
        });
      }
    }
    if (value.logs !== undefined && value.roles.length > 0) {
      context.addIssue({
        code: 'custom',
        path: ['logs'],
        message:
          'an application of several roles declares logs on each role that writes them',
      });
    }
    if (value.universalGates && value.universalGates.length > 0) {
      const reservedGateIds = new Set<string>(
        hasPerRoleComponents(value.roles)
          ? []
          : [
              `${value.id}-check`,
              `${value.id}-test`,
              ...(value.scripts.lifecycle !== undefined ? [`${value.id}-lifecycle`] : []),
            ],
      );
      for (const role of value.roles) {
        for (const gateId of roleComponentGateIds(role)) reservedGateIds.add(gateId);
      }
      for (const part of declaredParts) {
        if (part.scripts.check) reservedGateIds.add(`${part.id}-check`);
        if (part.scripts.test) reservedGateIds.add(`${part.id}-test`);
      }
      for (const refusal of managedApplicationUniversalGateRefusals({
        gates: value.universalGates,
        reservedGateIds,
      })) {
        context.addIssue({
          code: 'custom',
          path: refusal.path,
          message: refusal.message,
        });
      }
    }
    const declaredWireServices = value.runtime.wireServices ?? [];
    if (declaredWireServices.length > 0) {
      const allRuntimeStatePaths =
        value.roles.length === 0
          ? (value.runtimeStatePaths ?? [])
          : value.roles.flatMap((role) => role.runtimeStatePaths ?? []);
      for (const refusal of managedWireServiceRefusals({
        services: declaredWireServices,
        outputs: effectiveOutputs,
        roleIds: resolvedRoleIds,
        runtimeStatePaths: allRuntimeStatePaths,
      }))
        context.addIssue({
          code: 'custom',
          path: ['runtime', ...refusal.path],
          message: refusal.message,
        });
    }
  })
  .transform((value) => {
    const entrypoint = value.entrypoint ?? value.roles[0]?.entrypoint ?? '';
    const inputs = value.inputs ?? [
      ...new Set(value.roles.flatMap((role) => role.inputs ?? [])),
    ];
    const outputs = value.outputs ?? [
      ...new Set(value.roles.flatMap((role) => role.outputs ?? [])),
    ];
    const runtime =
      value.runtime.mode === 'pm2'
        ? value.runtime
        : {
            ...value.runtime,
            unit: value.runtime.unit ?? value.roles[0]?.unit ?? '',
            probe:
              value.runtime.probe ?? value.roles[0]?.readiness ?? FALLBACK_BOOT_PROBE,
          };
    return {
      ...value,
      entrypoint,
      inputs,
      outputs,
      runtime,
    };
  });

export type ManagedApplicationReleaseDeclaration = z.infer<
  typeof ManagedApplicationReleaseDeclarationSchema
>;

export type ManagedApplicationReadinessProbe = Omit<
  ReleaseProbe,
  'id' | 'phase' | 'process'
>;
