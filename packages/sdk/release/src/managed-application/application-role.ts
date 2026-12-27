import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import {
  type DeclaredBootProbe,
  DeclaredBootProbeSchema,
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
import {
  type CanonicalProcessLogs,
  CanonicalProcessLogsSchema,
} from '../contract/release-process.ts';
import { RuntimeResourceBudgetSchema } from '../contract/runtime-manifest.ts';
import {
  type SingleInstanceDeclaration,
  SingleInstanceSchema,
} from '../contract/single-instance.ts';
import { StatePathSchema } from '../contract/state-path.ts';
import { StopTimeoutMsSchema } from '../contract/stop-timeout.ts';
import { SuccessExitCodesSchema } from '../contract/success-exit-codes.ts';
import {
  type SystemdHandshake,
  SystemdHandshakeSchema,
} from '../contract/systemd-policy.ts';
import {
  type SystemdScheduledRun,
  SystemdScheduledRunSchema,
} from '../contract/systemd-schedule.ts';
import {
  type ApplicationRoleScripts,
  ApplicationRoleScriptsSchema,
} from './managed-application-role-components.ts';
import {
  type ManagedApplicationResourceLimits,
  ManagedApplicationResourceLimitsSchema,
} from './managed-application-universal-gates.ts';

type RuntimeResourceBudget = z.infer<typeof RuntimeResourceBudgetSchema>;

/**
 * The external resource only one consumer may hold at a time: a bot's polling session, a
 * single-writer lock. A role that holds one is replaced only after its predecessor is proven gone;
 * a systemd unit stops before it starts and states its own exit policy.
 */
export const ExclusiveResourceSchema = z.strictObject({
  resource: z.string().regex(/^[a-z0-9][a-z0-9:._-]{0,63}$/),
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
    id: KebabIdentifierSchema,
    entrypoint: RelativePathSchema,
    /** The name the node fills with this role's port; absent means it does not listen. */
    portEnvironmentName: EnvironmentNameSchema.optional(),
    /**
     * How this role proves it came up. For a listener that is an HTTP probe; for
     * a role with no listener it is the application-state form, which selects
     * nothing and reads the state the engine already owns.
     */
    readiness: DeclaredBootProbeSchema.optional(),
    /** A probe on this role that judges the release while the unit keeps its boot probe. */
    readinessProbeId: KebabIdentifierSchema.optional(),
    /**
     * The role's process says itself when it is ready, and its unit waits for that (`Type=notify`):
     * a start counts only after `bindReleasedApplication(...).ready()`, and a process that does not
     * call it within `timeoutMs` fails the start.
     */
    handshake: SystemdHandshakeSchema.optional(),
    /** Absent means the application's budget: a role does not have to differ. */
    resourceBudget: RuntimeResourceBudgetSchema.optional(),
    /** The systemd unit this role runs as, when the node supervises it that way. */
    unit: ServiceUnitSchema.optional(),
    /** The resource this role alone may hold; see `ExclusiveResourceSchema`. */
    exclusive: ExclusiveResourceSchema.optional(),
    /**
     * Declares that this role cannot run two instances at once; when routed behind the node's
     * traffic switch, releases pause requests, restart in place, check health, and resume.
     */
    singleInstance: SingleInstanceSchema.optional(),
    /** The arguments this role's launcher passes after the entrypoint; absent means `runtime.args`. */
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
    componentDependencies: z.array(KebabIdentifierSchema).optional(),
    /** Explicit per-role absolute systemd launcher override. */
    interpreter: AbsolutePathSchema.optional(),
    /** Arguments passed to the launcher before the entrypoint (for example `['--bun']`). */
    launcherArgs: z.array(z.string().min(1)).max(32).optional(),
    /** Fixed non-secret environment variables declared for this role's process. */
    environment: z.record(EnvironmentNameSchema, z.string()).optional(),
    /** State paths this role is told in its environment: absolute, or relative to the state root. */
    statePathsEnv: z.record(EnvironmentNameSchema, StatePathSchema).optional(),
    /** Per-role graceful stop window in milliseconds (systemd `TimeoutStopSec`). */
    stopTimeoutMs: StopTimeoutMsSchema.optional(),
    /**
     * Exit codes beside 0 with which this role's process reports a stop it was asked for (systemd
     * `SuccessExitStatus`): a server that exits `128 + signal` after its own `SIGTERM` cleanup
     * declares 143 here, or every release records the stop of its old process as a failure.
     */
    successExitCodes: SuccessExitCodesSchema.optional(),
    /** Custom relative log file paths for this role under the deployment state root. */
    logs: CanonicalProcessLogsSchema.optional(),
    /** Per-role build and gate resource limits overriding `application.resourceLimits`. */
    resourceLimits: ManagedApplicationResourceLimitsSchema.optional(),
    /** Additional release probes bound to this role (for example a Telegram Bot API probe). */
    probes: z
      .array(z.custom<ReleaseProbe>(isReleaseProbe, { error: 'role probe is invalid' }))
      .optional(),
    /** Additional declared probe ids attached selectively to this role's component when `universalProbes` is set. */
    componentProbes: z.array(KebabIdentifierSchema).optional(),
    /** Output-nested writable subtrees materialized as release-scoped state symlinks. */
    runtimeStatePaths: z.array(CanonicalRelativePosixPathSchema).optional(),
    /**
     * Output-nested directories whose files from the previous build the next build keeps serving
     * for one more build (`ReleaseProcess.previousBuildAssets`); `nextAppRole` declares its static
     * assets here.
     */
    previousBuildAssets: z.array(CanonicalRelativePosixPathSchema).optional(),
    /** Other role ids of this application that this role depends on for drain and start ordering. */
    dependsOn: z.array(KebabIdentifierSchema).optional(),
    /**
     * The role runs on a schedule instead of continuously: a systemd `oneshot` service its timer
     * starts (`calendar` or `everyMs`), at most `timeoutMs` per run, never two runs at once. It has
     * no process between its runs, so it declares nothing a running process has (port, readiness,
     * ordering) and is never the application's first role.
     */
    schedule: SystemdScheduledRunSchema.optional(),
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
    if (value.readinessProbeId !== undefined) {
      const probe = value.probes?.find(
        (candidate) => candidate.id === value.readinessProbeId,
      );
      if (
        probe?.phase !== 'post-activation' ||
        probe.availability?.requirement === 'optional'
      ) {
        add(
          ['readinessProbeId'],
          `role ${value.id} readiness must name a required post-activation probe on that role: ${value.readinessProbeId}`,
        );
      }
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
  });
export type ApplicationRole = z.infer<typeof ApplicationRoleSchema>;

/** A role with every default resolved, which is what the node actually binds. */
export interface ResolvedApplicationRole {
  id: string;
  entrypoint: string;
  processName: string;
  portEnvironmentName: string | null;
  readiness: DeclaredBootProbe | null;
  readinessProbeId?: string;
  /** The readiness handshake this role's unit waits for; omitted when it waits for none. */
  handshake?: SystemdHandshake;
  resourceBudget: RuntimeResourceBudget;
  unit: string;
  exclusive: ExclusiveResource | null;
  /** Single-instance switch-pause declaration for this role; omitted when dual-slot overlap applies. */
  singleInstance?: SingleInstanceDeclaration;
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
  /** Arguments passed to the launcher before the entrypoint; omitted when inheriting `runtime.launcherArgs`. */
  launcherArgs?: string[];
  /** Fixed non-secret environment variables for this role; omitted when empty. */
  environment?: Record<string, string>;
  /** Explicit existing absolute state paths for this role; omitted when empty. */
  statePathsEnv?: Record<string, string>;
  /** Per-role stop timeout override in milliseconds; omitted when inheriting application shutdown. */
  stopTimeoutMs?: number;
  /** Exit codes beside 0 the role's unit counts as a clean stop; omitted when none. */
  successExitCodes?: number[];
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
  /** Output-nested directories whose previous build files stay served one build longer; omitted when empty. */
  previousBuildAssets?: string[];
  /** Resolved dependency process names for this role; omitted when empty. */
  dependsOnProcessNames?: string[];
  /** The role's schedule; omitted for a role that runs continuously. */
  schedule?: SystemdScheduledRun;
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
  resourceBudget: RuntimeResourceBudget;
  observation?: { deploymentId: string; environment: string } | undefined;
  unit?: string | undefined;
  readiness?: DeclaredBootProbe | undefined;
  handshake?: SystemdHandshake | undefined;
  portEnvironmentName?: string | undefined;
  exclusive?: ExclusiveResource | undefined;
  singleInstance?: SingleInstanceDeclaration | undefined;
  runtimeStatePaths?: readonly string[] | undefined;
}): ResolvedApplicationRole[] {
  const prefix = deploymentProcessPrefix(input.applicationId, input.observation);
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
        ...(input.handshake ? { handshake: { ...input.handshake } } : {}),
        resourceBudget: input.resourceBudget,
        unit: input.unit ?? `${prefix}.service`,
        exclusive: input.exclusive ?? null,
        ...(input.singleInstance !== undefined
          ? {
              singleInstance:
                input.singleInstance === true ? true : { ...input.singleInstance },
            }
          : {}),
        args: null,
        ...(runtimeStatePaths ? { runtimeStatePaths } : {}),
        primary: true,
      },
    ];
  }
  const processNameByRoleId = new Map<string, string>(
    input.roles.map((role) => [role.id, `${prefix}-${role.id}`]),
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
      processName: `${prefix}-${role.id}`,
      portEnvironmentName: role.portEnvironmentName ?? null,
      readiness: role.readiness ?? null,
      ...(role.readinessProbeId !== undefined
        ? { readinessProbeId: role.readinessProbeId }
        : {}),
      ...(role.handshake ? { handshake: { ...role.handshake } } : {}),
      resourceBudget: role.resourceBudget ?? input.resourceBudget,
      /* One role and no unit of its own reads as the application's unit, or derives `<prefix>-<role>.service`. */
      unit:
        role.unit ??
        (input.roles.length === 1
          ? (input.unit ?? `${prefix}-${role.id}.service`)
          : `${prefix}-${role.id}.service`),
      exclusive: role.exclusive ?? null,
      ...(role.singleInstance !== undefined
        ? {
            singleInstance:
              role.singleInstance === true ? true : { ...role.singleInstance },
          }
        : {}),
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
      ...(role.launcherArgs !== undefined
        ? { launcherArgs: [...role.launcherArgs] }
        : {}),
      ...(role.environment && Object.keys(role.environment).length > 0
        ? { environment: { ...role.environment } }
        : {}),
      ...(role.statePathsEnv && Object.keys(role.statePathsEnv).length > 0
        ? { statePathsEnv: { ...role.statePathsEnv } }
        : {}),
      ...(role.stopTimeoutMs !== undefined ? { stopTimeoutMs: role.stopTimeoutMs } : {}),
      ...(role.successExitCodes !== undefined
        ? { successExitCodes: [...role.successExitCodes] }
        : {}),
      ...(role.schedule !== undefined
        ? {
            schedule: {
              ...role.schedule,
              schedule: { ...role.schedule.schedule },
            },
          }
        : {}),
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
      ...(role.previousBuildAssets?.length
        ? { previousBuildAssets: [...role.previousBuildAssets] }
        : {}),
      ...(dependsOnProcessNames ? { dependsOnProcessNames } : {}),
      primary: index === 0,
    };
  });
}
