import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { canonicalDigest } from '../../../src/index.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import { type ManagedBootProbe, ManagedBootProbeSchema } from '../contract/boot-probe.ts';
import { RelativePathSchema } from '../contract/paths.ts';
import { isReleaseProbe } from '../contract/project-capability-guards.ts';
import {
  type CanonicalProcessLogs,
  CanonicalProcessLogsSchema,
  type ProcessRestartPolicy,
  ProcessRestartPolicySchema,
} from '../contract/release-process.ts';
import { RuntimeResourceBudgetSchema } from '../contract/runtime-manifest.ts';
import {
  type StopExitPolicy,
  StopExitPolicySchema,
} from '../contract/stop-exit-policy.ts';
import { StopTimeoutMsSchema } from '../contract/stop-timeout.ts';
import {
  type ApplicationRoleScripts,
  ApplicationRoleScriptsSchema,
  CanonicalRuntimeStatePathSchema,
} from './managed-application-role-components.ts';
import {
  type ManagedApplicationResourceLimits,
  ManagedApplicationResourceLimitsSchema,
} from './managed-application-universal-gates.ts';

const IdentifierSchema = z.string().regex(/^[a-z0-9-]+$/);
const EnvironmentNameSchema = z.string().regex(/^[A-Z][A-Z0-9_]*$/);
const ServiceUnitSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@:-]*\.service$/);

export const ApplicationRoleResourceBudgetSchema = RuntimeResourceBudgetSchema;
type ApplicationRoleResourceBudget = z.infer<typeof ApplicationRoleResourceBudgetSchema>;

/**
 * The external resource only one consumer may hold at a time: a bot's polling session, a
 * single-writer lock. A role that holds one is replaced only after its predecessor is proven gone.
 *
 * Under PM2 the proof is the stop contract: the exit codes the application's signal handlers end
 * with once they have drained, which the stop reads back. A systemd unit stops before it starts and
 * states its own exit policy, so it names the resource and nothing else.
 */
export const ExclusiveResourceSchema = z.strictObject({
  resource: z.string().regex(/^[a-z0-9][a-z0-9:._-]{0,63}$/),
  stopExit: StopExitPolicySchema.optional(),
});
type ExclusiveResource = z.infer<typeof ExclusiveResourceSchema>;

/**
 * A role is the unit that runs, and an application has more than one.
 *
 * Everything downstream — the process, the supervised target, the readiness
 * verdict, the port the node reserves, the route that points at it — is a
 * property of a role rather than of an application. Modelled as one entrypoint
 * with one port name, an application with two HTTP roles could not be expressed
 * at all: the second role's port was unreserved, its readiness was somebody
 * else's, and its process was not in the manifest the node reconciles against.
 *
 * Listening is optional and its absence is a complete answer. A queue worker, a
 * bot or a scheduler is a whole role; it holds no port, gets no release
 * readiness probe, and activation's own process evidence is what covers it.
 * Inventing a probe for it would be inventing a verdict.
 */
export const ApplicationRoleSchema = z
  .strictObject({
    id: IdentifierSchema,
    entrypoint: RelativePathSchema,
    /** The name the node fills with this role's port; absent means it does not listen. */
    portEnvironmentName: EnvironmentNameSchema.optional(),
    /**
     * How this role proves it came up. For a listener that is an HTTP probe; for
     * a role with no listener it is the application-state form, which selects
     * nothing and reads the state the engine already owns.
     */
    readiness: ManagedBootProbeSchema.optional(),
    /** Absent means the application's budget: a role does not have to differ. */
    resourceBudget: ApplicationRoleResourceBudgetSchema.optional(),
    /** The systemd unit this role runs as, when the node supervises it that way. */
    unit: ServiceUnitSchema.optional(),
    /** Absent means `<applicationId>-<roleId>`, which is what keeps two roles apart. */
    processName: z.string().min(1).optional(),
    /** The resource this role alone may hold; see `ExclusiveResourceSchema`. */
    exclusive: ExclusiveResourceSchema.optional(),
    /**
     * The arguments this role's launcher passes after the entrypoint; under systemd absent means
     * the application's `runtime.args`, and under PM2 absent means none.
     */
    args: z.array(z.string()).optional(),
    /** Process working directory relative to the release root; absent means `packageRoot` or the application's. */
    cwd: RelativePathSchema.optional(),
    /** Package directory where this role's scripts run; absent means the application's `packageRoot`. */
    packageRoot: RelativePathSchema.optional(),
    /** Selective component input globs for this role; must be paired with `outputs`. */
    inputs: z.array(z.string().min(1)).min(1).optional(),
    /** Selective component outputs for this role; must be paired with `inputs`. */
    outputs: z.array(RelativePathSchema).min(1).optional(),
    /** Package scripts for building and validating this role's component. */
    scripts: ApplicationRoleScriptsSchema.optional(),
    /** Shared parts or sibling role component ids whose change selects this role's component too. */
    componentDependencies: z.array(IdentifierSchema).optional(),
    /** Explicit absolute interpreter for PM2 process launch or per-role systemd launcher override. */
    interpreter: AbsolutePathSchema.optional(),
    /** Arguments passed to `interpreter` / `runtime.launcher` before the entrypoint (e.g. `['--bun']`). */
    interpreterArgs: z
      .array(z.string().refine((value) => !/[\0\r\n]/.test(value)))
      .max(256)
      .optional(),
    /** Fixed non-secret environment variables declared for this role's process. */
    environment: z.record(EnvironmentNameSchema, z.string()).optional(),
    /** Explicit existing absolute state paths exported as environment variables for this role. */
    statePathsEnv: z.record(EnvironmentNameSchema, AbsolutePathSchema).optional(),
    /** Per-role graceful stop window in milliseconds (PM2 `kill_timeout`, systemd `TimeoutStopSec`). */
    stopTimeoutMs: StopTimeoutMsSchema.optional(),
    /** PM2-only admissible signal exit codes for this role's stop contract (never under systemd). */
    stopExitPolicy: StopExitPolicySchema.optional(),
    /** PM2-only restart policy for this role (never under systemd; systemd uses `runtime.policy.restart`). */
    restart: ProcessRestartPolicySchema.optional(),
    /** Custom relative log file paths for this role under the deployment state root. */
    logs: CanonicalProcessLogsSchema.optional(),
    /** Per-role build and gate resource limits overriding `application.resourceLimits`. */
    resourceLimits: ManagedApplicationResourceLimitsSchema.optional(),
    /** Additional release probes bound to this role (for example a Telegram Bot API probe). */
    probes: z
      .array(z.custom<ReleaseProbe>(isReleaseProbe, { error: 'role probe is invalid' }))
      .optional(),
    /** Additional declared probe ids attached selectively to this role's component when `universalProbes` is set. */
    componentProbes: z.array(IdentifierSchema).optional(),
    /** Output-nested writable subtrees materialized as release-scoped state symlinks. */
    runtimeStatePaths: z.array(CanonicalRuntimeStatePathSchema).optional(),
    /** Other role ids of this application that this role depends on for drain and start ordering. */
    dependsOn: z.array(IdentifierSchema).optional(),
  })
  .superRefine((value, context) => {
    const add = (path: string[], message: string) =>
      context.addIssue({ code: 'custom', path, message });
    if (value.portEnvironmentName === undefined && value.readiness?.kind === 'http') {
      add(
        ['readiness'],
        `role ${value.id} declares no port and an HTTP readiness probe: a role that opens no port has nothing to answer it with`,
      );
    }
    if ((value.inputs !== undefined) !== (value.outputs !== undefined)) {
      add(
        [value.inputs === undefined ? 'inputs' : 'outputs'],
        `role ${value.id} must declare both inputs and outputs to define a per-role component boundary`,
      );
    }
    if (value.outputs !== undefined) {
      if (new Set(value.outputs).size !== value.outputs.length) {
        add(['outputs'], `role ${value.id} outputs must be unique`);
      }
    }
    if (value.stopExitPolicy !== undefined && value.exclusive?.stopExit !== undefined) {
      const left = [...value.stopExitPolicy.codes].sort().join(',');
      const right = [...value.exclusive.stopExit.codes].sort().join(',');
      if (left !== right) {
        add(
          ['stopExitPolicy'],
          `role ${value.id} declares conflicting stopExitPolicy and exclusive.stopExit`,
        );
      }
    }
  });
export type ApplicationRole = z.infer<typeof ApplicationRoleSchema>;

/** A role with every default resolved, which is what the node actually binds. */
export interface ResolvedApplicationRole {
  id: string;
  entrypoint: string;
  processName: string;
  portEnvironmentName: string | null;
  readiness: ManagedBootProbe | null;
  resourceBudget: ApplicationRoleResourceBudget;
  unit: string | null;
  exclusive: ExclusiveResource | null;
  /** The launcher arguments this role declared; null means the application's. */
  args: string[] | null;
  /** Process working directory declared for this role; omitted when inheriting the application's. */
  cwd?: string;
  /** Package root declared for this role's scripts; omitted when inheriting the application's. */
  packageRoot?: string;
  /** Per-role component input globs; omitted when using the single-component layout. */
  inputs?: string[];
  /** Per-role component outputs; omitted when using the single-component layout. */
  outputs?: string[];
  /** Per-role scripts; omitted when inheriting the application's scripts. */
  scripts?: ApplicationRoleScripts;
  /** Per-role component dependencies; omitted when empty. */
  componentDependencies?: string[];
  /** Explicit interpreter declared for this role; omitted when absent. */
  interpreter?: string;
  /** Explicit interpreter arguments declared for this role; omitted when absent. */
  interpreterArgs?: string[];
  /** Fixed non-secret environment variables for this role; omitted when empty. */
  environment?: Record<string, string>;
  /** Explicit existing absolute state paths for this role; omitted when empty. */
  statePathsEnv?: Record<string, string>;
  /** Per-role stop timeout override in milliseconds; omitted when inheriting application shutdown. */
  stopTimeoutMs?: number;
  /** PM2 stop exit policy declared on this role; omitted when absent. */
  stopExitPolicy?: StopExitPolicy;
  /** PM2 restart policy declared on this role; omitted when absent. */
  restart?: ProcessRestartPolicy;
  /** Custom log file paths declared for this role; omitted when using default layout. */
  logs?: CanonicalProcessLogs;
  /** Per-role build/gate resource limits overriding application defaults; omitted when absent. */
  resourceLimits?: ManagedApplicationResourceLimits;
  /** Extra release probes bound to this role; omitted when empty. */
  probes?: ReleaseProbe[];
  /** Additional declared probe ids attached selectively to this role's component; omitted when empty. */
  componentProbes?: string[];
  /** Output-nested writable subtrees declared for this role; omitted when empty. */
  runtimeStatePaths?: string[];
  /** Resolved dependency process names for this role; omitted when empty. */
  dependsOnProcessNames?: string[];
  /** True for the role the single-role shorthand describes, false for the rest. */
  primary: boolean;
}

const MAX_DEPLOYMENT_PREFIX_LENGTH = 63;
const DEPLOYMENT_PREFIX_HASH_LENGTH = 8;

function boundedDeploymentPrefix(base: string, hash: string): string {
  const maxBaseLength = MAX_DEPLOYMENT_PREFIX_LENGTH - 1 - hash.length;
  const trimmed = base.slice(0, maxBaseLength).replace(/-+$/, '') || 'app';
  return `${trimmed}-${hash}`;
}

/**
 * The prefix a deployment's process names and kit services carry.
 *
 * Primary production keeps the bare application id so existing single-environment projects keep
 * their exact process names. Non-production primary environments append `-<environment>` (bounded
 * to 63 characters with a deterministic hash if needed), and non-primary deployments carry a
 * deterministic hash of `(deploymentId, environment)` so distinct pairs never collide and every
 * result satisfies `WireKitProjectIdSchema`.
 */
export function deploymentProcessPrefix(
  applicationId: string,
  observation?: { deploymentId: string; environment: string },
): string {
  if (
    !observation ||
    (observation.deploymentId === 'primary' && observation.environment === 'production')
  ) {
    return applicationId;
  }
  const hash = canonicalDigest({
    deploymentId: observation.deploymentId,
    environment: observation.environment,
  }).slice(0, DEPLOYMENT_PREFIX_HASH_LENGTH);
  if (observation.deploymentId === 'primary') {
    const candidate = `${applicationId}-${observation.environment}`;
    return candidate.length <= MAX_DEPLOYMENT_PREFIX_LENGTH
      ? candidate
      : boundedDeploymentPrefix(candidate, hash);
  }
  return boundedDeploymentPrefix(
    `${applicationId}-${observation.deploymentId}-${observation.environment}`,
    hash,
  );
}

/**
 * The shorthand and the list are one shape.
 *
 * An application that declares no roles is an application with one, described
 * by the fields it already had. Resolving both forms here means nothing
 * downstream asks which form was written — the alternative was a branch at
 * every consumer, and branches at every consumer are how two spellings of one
 * thing start to disagree.
 */
export function resolveApplicationRoles(input: {
  applicationId: string;
  entrypoint: string;
  roles: readonly ApplicationRole[];
  resourceBudget: ApplicationRoleResourceBudget;
  observation?: { deploymentId: string; environment: string } | undefined;
  unit?: string | undefined;
  readiness?: ManagedBootProbe | undefined;
  portEnvironmentName?: string | undefined;
  exclusive?: ExclusiveResource | undefined;
  runtimeStatePaths?: readonly string[] | undefined;
}): ResolvedApplicationRole[] {
  const prefix = deploymentProcessPrefix(input.applicationId, input.observation);
  /*
   * A second deployment of one application lives beside the first under its own prefix. A role
   * that names its process itself steps outside that prefix, and the name it picks may be the one
   * the first deployment holds: the same declaration read for two environments would then start
   * both under one process name, and the later release would replace the earlier one's process.
   */
  if (prefix !== input.applicationId) {
    for (const role of input.roles) {
      const name = role.processName;
      if (name !== undefined && name !== prefix && !name.startsWith(`${prefix}-`))
        throw new Error(
          `role ${role.id} names its process ${name}: a deployment beside primary production keeps its process names under ${prefix}, because a name outside it may be the one production holds`,
        );
    }
  }
  if (input.roles.length === 0) {
    const runtimeStatePaths = input.runtimeStatePaths?.length
      ? [...input.runtimeStatePaths]
      : undefined;
    return [
      {
        id: input.applicationId,
        entrypoint: input.entrypoint,
        processName: prefix,
        portEnvironmentName: input.portEnvironmentName ?? null,
        readiness: input.readiness ?? null,
        resourceBudget: input.resourceBudget,
        unit: input.unit ?? null,
        exclusive: input.exclusive ?? null,
        args: null,
        ...(runtimeStatePaths ? { runtimeStatePaths } : {}),
        primary: true,
      },
    ];
  }
  const processNameByRoleId = new Map<string, string>(
    input.roles.map((role) => [role.id, role.processName ?? `${prefix}-${role.id}`]),
  );
  return input.roles.map((role, index) => {
    const runtimeStatePaths = role.runtimeStatePaths?.length
      ? [...role.runtimeStatePaths]
      : undefined;
    const dependsOnProcessNames = role.dependsOn?.length
      ? role.dependsOn.map((dependencyId) => {
          const target = processNameByRoleId.get(dependencyId);
          if (target === undefined)
            throw new Error(`role ${role.id} depends on unknown role ${dependencyId}`);
          return target;
        })
      : undefined;
    return {
      id: role.id,
      entrypoint: role.entrypoint,
      processName: role.processName ?? `${prefix}-${role.id}`,
      portEnvironmentName: role.portEnvironmentName ?? null,
      readiness: role.readiness ?? null,
      resourceBudget: role.resourceBudget ?? input.resourceBudget,
      /* One role and no unit of its own reads as the application's unit. */
      unit: role.unit ?? (input.roles.length === 1 ? (input.unit ?? null) : null),
      exclusive: role.exclusive ?? null,
      args: role.args ? [...role.args] : null,
      ...(role.cwd !== undefined ? { cwd: role.cwd } : {}),
      ...(role.packageRoot !== undefined ? { packageRoot: role.packageRoot } : {}),
      ...(role.inputs !== undefined ? { inputs: [...role.inputs] } : {}),
      ...(role.outputs !== undefined ? { outputs: [...role.outputs] } : {}),
      ...(role.scripts !== undefined ? { scripts: { ...role.scripts } } : {}),
      ...(role.componentDependencies?.length
        ? { componentDependencies: [...role.componentDependencies] }
        : {}),
      ...(role.interpreter !== undefined ? { interpreter: role.interpreter } : {}),
      ...(role.interpreterArgs !== undefined
        ? { interpreterArgs: [...role.interpreterArgs] }
        : {}),
      ...(role.environment && Object.keys(role.environment).length > 0
        ? { environment: { ...role.environment } }
        : {}),
      ...(role.statePathsEnv && Object.keys(role.statePathsEnv).length > 0
        ? { statePathsEnv: { ...role.statePathsEnv } }
        : {}),
      ...(role.stopTimeoutMs !== undefined ? { stopTimeoutMs: role.stopTimeoutMs } : {}),
      ...(role.stopExitPolicy !== undefined
        ? {
            stopExitPolicy: {
              ...role.stopExitPolicy,
              codes: [...role.stopExitPolicy.codes],
            },
          }
        : {}),
      ...(role.restart !== undefined ? { restart: { ...role.restart } } : {}),
      ...(role.logs !== undefined ? { logs: { ...role.logs } } : {}),
      ...(role.resourceLimits !== undefined
        ? {
            resourceLimits: {
              ...(role.resourceLimits.gates
                ? { gates: { ...role.resourceLimits.gates } }
                : {}),
              ...(role.resourceLimits.builds
                ? { builds: { ...role.resourceLimits.builds } }
                : {}),
            },
          }
        : {}),
      ...(role.probes?.length ? { probes: [...role.probes] } : {}),
      ...(role.componentProbes?.length
        ? { componentProbes: [...role.componentProbes] }
        : {}),
      ...(runtimeStatePaths ? { runtimeStatePaths } : {}),
      ...(dependsOnProcessNames ? { dependsOnProcessNames } : {}),
      primary: index === 0,
    };
  });
}
