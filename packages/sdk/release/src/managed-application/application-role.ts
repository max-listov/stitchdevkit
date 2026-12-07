import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { canonicalDigest } from '../../../src/index.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import { type ManagedBootProbe, ManagedBootProbeSchema } from '../contract/boot-probe.ts';
import { RelativePathSchema } from '../contract/paths.ts';
import { isReleaseProbe } from '../contract/project-capability-guards.ts';
import {
  type StopExitPolicy,
  StopExitPolicySchema,
} from '../contract/stop-exit-policy.ts';
import {
  type ApplicationRoleScripts,
  ApplicationRoleScriptsSchema,
  CanonicalRuntimeStatePathSchema,
  roleDependencyRefusals,
  roleLaunchAndBoundaryRefusals,
  runtimeStatePathRefusals,
} from './managed-application-role-components.ts';

const IdentifierSchema = z.string().regex(/^[a-z0-9-]+$/);
const EnvironmentNameSchema = z.string().regex(/^[A-Z][A-Z0-9_]*$/);
const ServiceUnitSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@:-]*\.service$/);

const ApplicationRoleResourceBudgetSchema = z.strictObject({
  memoryMb: z.number().int().positive(),
  cpuPercent: z.number().positive().max(100),
});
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
    /** Selective component outputs for this role; must be paired with `inputs` and contain `entrypoint`. */
    outputs: z.array(RelativePathSchema).min(1).optional(),
    /** Package scripts for building and validating this role's component. */
    scripts: ApplicationRoleScriptsSchema.optional(),
    /** Shared parts or sibling role component ids whose change selects this role's component too. */
    componentDependencies: z.array(IdentifierSchema).optional(),
    /** Explicit absolute interpreter for PM2 process launch or per-role systemd launcher override. */
    interpreter: AbsolutePathSchema.optional(),
    /** Arguments passed to `interpreter` before the entrypoint under PM2. */
    interpreterArgs: z.array(z.string()).max(256).optional(),
    /** Fixed non-secret environment variables declared for this role's process. */
    environment: z.record(EnvironmentNameSchema, z.string()).optional(),
    /** PM2-only admissible signal exit codes for this role's stop contract (never under systemd). */
    stopExitPolicy: StopExitPolicySchema.optional(),
    /** Additional release probes bound to this role (for example a Telegram Bot API probe). */
    probes: z
      .array(z.custom<ReleaseProbe>(isReleaseProbe, { error: 'role probe is invalid' }))
      .optional(),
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
    if (value.interpreterArgs !== undefined && value.interpreter === undefined) {
      add(
        ['interpreterArgs'],
        `role ${value.id} declares interpreterArgs without interpreter`,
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
      const inOutputs = value.outputs.some(
        (output) =>
          value.entrypoint === output || value.entrypoint.startsWith(`${output}/`),
      );
      if (!inOutputs) {
        add(
          ['entrypoint'],
          `role ${value.id} has an entrypoint outside its declared outputs`,
        );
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
  /** PM2 stop exit policy declared on this role; omitted when absent. */
  stopExitPolicy?: StopExitPolicy;
  /** Extra release probes bound to this role; omitted when empty. */
  probes?: ReleaseProbe[];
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
      ...(role.interpreterArgs?.length
        ? { interpreterArgs: [...role.interpreterArgs] }
        : {}),
      ...(role.environment && Object.keys(role.environment).length > 0
        ? { environment: { ...role.environment } }
        : {}),
      ...(role.stopExitPolicy !== undefined
        ? {
            stopExitPolicy: {
              ...role.stopExitPolicy,
              codes: [...role.stopExitPolicy.codes],
            },
          }
        : {}),
      ...(role.probes?.length ? { probes: [...role.probes] } : {}),
      ...(runtimeStatePaths ? { runtimeStatePaths } : {}),
      ...(dependsOnProcessNames ? { dependsOnProcessNames } : {}),
      primary: index === 0,
    };
  });
}

type ApplicationRoleRefusal = { path: (string | number)[]; message: string };

/**
 * Everything a set of roles can be wrong about, checked where it is written.
 *
 * Each of these becomes a wrong answer rather than a crash if it survives to
 * runtime: two roles on one port name get one reservation between them, two
 * roles on one unit overwrite each other's supervision, and a route pointing at
 * a role nobody declared is a domain sending traffic to nothing.
 */
export function applicationRoleRefusals(input: {
  roles: readonly ApplicationRole[];
  outputs: readonly string[];
  supervision: 'pm2' | 'systemd';
  routeTargetIds: readonly string[];
  staticTargetIds?: readonly string[];
}): ApplicationRoleRefusal[] {
  const refusals: ApplicationRoleRefusal[] = [];
  if (input.roles.length === 0) return refusals;
  const declared = (values: readonly (string | null | undefined)[]) =>
    values.filter((value): value is string => typeof value === 'string');
  const duplicates = (values: readonly string[]) =>
    [...new Set(values.filter((value, index) => values.indexOf(value) !== index))].sort();

  for (const duplicate of duplicates(input.roles.map((role) => role.id))) {
    refusals.push({ path: ['roles'], message: `role ${duplicate} is declared twice` });
  }
  refusals.push(
    ...roleLaunchAndBoundaryRefusals({
      roles: input.roles,
      outputs: input.outputs,
      supervision: input.supervision,
    }),
  );
  for (const duplicate of duplicates(
    declared(input.roles.map((role) => role.portEnvironmentName)),
  )) {
    refusals.push({
      path: ['roles'],
      message: `${duplicate} names the port of more than one role: two roles cannot share one name and expect two ports`,
    });
  }
  for (const duplicate of duplicates(declared(input.roles.map((role) => role.unit)))) {
    refusals.push({
      path: ['roles'],
      message: `${duplicate} is the unit of more than one role`,
    });
  }
  if (input.supervision === 'systemd' && input.roles.length > 1) {
    for (const role of input.roles) {
      if (!role.unit) {
        refusals.push({
          path: ['roles'],
          message: `role ${role.id} declares no unit: with more than one role the node cannot supervise them all as one service`,
        });
      }
      if (!role.readiness) {
        refusals.push({
          path: ['roles'],
          message: `role ${role.id} declares no readiness: a supervised unit that proves nothing came up is a unit nobody can call failed`,
        });
      }
    }
  }
  const roleIds = new Set(input.roles.map((role) => role.id));
  const staticTargetIds = new Set(input.staticTargetIds ?? []);
  for (const targetId of [...new Set(input.routeTargetIds)].sort()) {
    if (!roleIds.has(targetId) && !staticTargetIds.has(targetId)) {
      refusals.push({
        path: ['routes'],
        message:
          staticTargetIds.size === 0
            ? `route target ${targetId} names no declared role`
            : `route target ${targetId} names no declared role or static target`,
      });
    }
  }
  refusals.push(
    ...runtimeStatePathRefusals({
      paths: input.roles.flatMap((role) => role.runtimeStatePaths ?? []),
      outputs: input.outputs,
      entrypoints: input.roles.map((role) => role.entrypoint),
      issuePath: ['roles'],
    }),
    ...roleDependencyRefusals(input.roles),
  );
  return refusals;
}

/**
 * What the exclusive resources of the resolved roles cannot be: held by two roles, or declared the
 * wrong way for the supervision that stops them.
 */
export function exclusiveResourceRefusals(input: {
  roles: readonly ResolvedApplicationRole[];
  supervision: 'pm2' | 'systemd';
}): ApplicationRoleRefusal[] {
  const refusals: ApplicationRoleRefusal[] = [];
  const seen = new Map<string, string>();
  for (const role of input.roles) {
    if (!role.exclusive) continue;
    const holder = seen.get(role.exclusive.resource);
    if (holder !== undefined)
      refusals.push({
        path: ['roles'],
        message: `roles ${holder} and ${role.id} both hold the exclusive resource ${role.exclusive.resource}: one resource has one holder`,
      });
    seen.set(role.exclusive.resource, role.id);
    if (input.supervision === 'pm2' && !role.exclusive.stopExit)
      refusals.push({
        path: ['roles'],
        message: `role ${role.id} holds the exclusive resource ${role.exclusive.resource} and declares no stopExit: its predecessor must be proven gone by a stop that exits by a declared code, and a deleted name proves nothing`,
      });
    if (input.supervision === 'systemd' && role.exclusive.stopExit)
      refusals.push({
        path: ['roles'],
        message: `role ${role.id} declares stopExit and runs under a systemd unit, which states its own exit policy`,
      });
  }
  return refusals;
}

/** The port names a set of roles asks the node to fill, in declaration order. */
export function applicationRolePortNames(
  roles: readonly ResolvedApplicationRole[],
): string[] {
  return roles
    .map((role) => role.portEnvironmentName)
    .filter((name): name is string => name !== null);
}
