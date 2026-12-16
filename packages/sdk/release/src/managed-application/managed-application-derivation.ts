import { createSystemdSupervisor } from '../adapters/systemd.ts';
import type { SystemdSupervisorDriver } from '../adapters/systemd-host-driver.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import {
  addressBootProbe,
  type DeclaredBootProbe,
  isRoleHttpBootProbe,
} from '../contract/boot-probe.ts';
import type { ReleaseCommand } from '../contract/command-schema.ts';
import { DEFAULT_MANAGED_LOG_LIFECYCLE } from '../contract/managed-log-lifecycle.ts';
import type { ReleaseProjectInput } from '../contract/project.ts';
import type { ProductionRuntimeTarget } from '../contract/runtime-manifest.ts';
import { withWireKitProject } from '../contract/wire-kit.ts';
import {
  deploymentProcessPrefix,
  type ResolvedApplicationRole,
  resolveApplicationRoles,
} from './application-role.ts';
import { managedApplicationStateReleaseProbe } from './managed-application-readiness.ts';
import {
  DEFAULT_SYSTEMD_FALLBACK_BOOT_PROBE,
  DEFAULT_SYSTEMD_PROCESS_BOOT_PROBE,
  type ManagedApplicationReadinessProbe,
  type ManagedApplicationReleaseDeclaration,
} from './managed-application-release-schema.ts';
import { scheduledRoleBinding } from './managed-application-scheduled-roles.ts';

/**
 * Readiness is a property of the role, declared once.
 *
 * It used to be declared twice: the runtime declaration named a boot probe, and
 * the caller passed a readiness probe beside it — two statements about one
 * question, free to disagree. When the caller passes none, each probe is
 * derived from what its role already declared.
 *
 * A role that declares no listener gets no probe at all, and that is the honest
 * answer rather than an omission: a queue, a bot or a scheduler is a complete
 * role, activation's own process evidence covers it, and inventing a probe
 * would be inventing a verdict. With two HTTP roles there are two probes, each
 * bound to the process it judges — one verdict per role, never one for the
 * application.
 */
export function derivedProbes(
  roles: readonly ResolvedApplicationRole[],
  readiness: ManagedApplicationReadinessProbe | undefined,
  probeIdOf: (role: ResolvedApplicationRole) => string,
): ReleaseProbe[] {
  const probes: ReleaseProbe[] = [];
  for (const role of roles) {
    /*
     * An explicitly passed probe belongs to the role the shorthand describes.
     * It cannot be spread across several: it verifies one thing, and which one
     * is a question only the caller could answer.
     */
    if (role.primary && readiness && role.readinessProbeId !== undefined)
      throw new Error(
        `role ${role.id} already names readiness probe ${role.readinessProbeId}, so the application cannot also override its readiness`,
      );
    const declared =
      (role.primary ? readiness : undefined) ??
      (role.readiness && role.readinessProbeId === undefined
        ? readinessFromDeclaration(role.readiness, role)
        : null);
    if (declared) {
      probes.push({
        ...declared,
        id: probeIdOf(role),
        phase: 'post-activation',
        process: role.processName,
      });
    }
    for (const roleProbe of role.probes ?? []) {
      if (roleProbe.process !== undefined && roleProbe.process !== role.processName)
        throw new Error(
          `role ${role.id} probe ${roleProbe.id} names process ${roleProbe.process}, expected ${role.processName}`,
        );
      probes.push(
        roleProbe.phase === 'pre-activation' || roleProbe.process !== undefined
          ? roleProbe
          : { ...roleProbe, process: role.processName },
      );
    }
  }
  return probes;
}

/**
 * The declared boot probe, read as a release probe — both forms of it.
 *
 * Only the HTTP form used to be derivable, because the state form needs a
 * passport and a runtime root and those belong to the release rather than to
 * the declaration. So a role declaring `application-state` readiness got no
 * probe at all, and the note beside it said a caller wanting that form would
 * pass `readiness` explicitly. On the canonical path there is no such caller.
 * The result was that a role with no HTTP listener went through activation,
 * restart and reconcile without the one evaluator all three exist to share.
 *
 * The state form resolves its binding when it is verified instead of when it is
 * declared, which is when the release knows both. A role that declares nothing
 * still gets nothing, and that remains the honest answer rather than an
 * omission: activation's own process evidence covers it, and inventing a probe
 * would be inventing a verdict.
 */
function readDottedField(payload: unknown, fieldPath: string): unknown {
  let current: unknown = payload;
  for (const segment of fieldPath.split('.')) {
    if (typeof current !== 'object' || current === null || !(segment in current)) {
      return undefined;
    }
    current = Reflect.get(current, segment);
  }
  return current;
}

function readinessFromDeclaration(
  probe: DeclaredBootProbe,
  role: Pick<ResolvedApplicationRole, 'processName' | 'portEnvironmentName'>,
): ManagedApplicationReadinessProbe | null {
  if (probe.kind === 'application-state') {
    return managedApplicationStateReleaseProbe({ timeoutMs: probe.timeoutMs });
  }
  if (probe.kind !== 'http') return null;
  const timeoutMs = probe.timeoutMs;
  const expectedJson = isRoleHttpBootProbe(probe) ? probe.json : undefined;
  return {
    async verify(context): Promise<undefined> {
      /* A role's path is addressed on the port the node issued the process this release bound. */
      const variable = role.portEnvironmentName;
      const addressed = addressBootProbe(probe, {
        process: role.processName,
        variable,
        port:
          variable === null
            ? undefined
            : context.processBindings[role.processName]?.releaseEnvironment?.[variable],
      });
      if (addressed.kind !== 'http') return undefined;
      const url = addressed.url;
      const response = await fetch(url, {
        ...(addressed.headers !== undefined ? { headers: addressed.headers } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      }).catch((error: unknown) => {
        throw new Error(
          `managed application readiness: ${url} did not answer within ${timeoutMs}ms: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      if (!response.ok) {
        throw new Error(
          `managed application readiness: ${url} answered ${response.status}`,
        );
      }
      if (expectedJson !== undefined) {
        let payload: unknown;
        try {
          payload = await response.json();
        } catch (error: unknown) {
          throw new Error(
            `managed application readiness: ${url} returned non-JSON body: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        for (const [fieldPath, expected] of Object.entries(expectedJson)) {
          const actual = readDottedField(payload, fieldPath);
          if (actual !== expected) {
            throw new Error(
              `managed application readiness: ${url} expected ${fieldPath}=${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
            );
          }
        }
      }
      return undefined;
    },
  };
}

export function readinessProbeId(
  role: Pick<ResolvedApplicationRole, 'id' | 'readinessProbeId'>,
): string {
  return role.readinessProbeId ?? `${role.id}-readiness`;
}

/** All declared probe ids bound to `role` that exist in `probeIds`. */
export function roleProbeIds(
  role: ResolvedApplicationRole,
  probeIds: ReadonlySet<string>,
  declaredProbes: readonly ReleaseProbe[] = [],
): string[] {
  const ids = [
    ...(probeIds.has(readinessProbeId(role)) ? [readinessProbeId(role)] : []),
    ...(role.probes ?? []).map((probe) => probe.id).filter((id) => probeIds.has(id)),
    ...declaredProbes
      .filter((probe) => probe.process === role.processName && probeIds.has(probe.id))
      .map((probe) => probe.id),
  ];
  return [...new Set(ids)];
}

/** Whether every declared role is non-HTTP and the application declares no HTTP routes or served static parts. */
export function isNonHttpOnlyApplication(
  application: ManagedApplicationReleaseDeclaration,
  roles: readonly ResolvedApplicationRole[],
): boolean {
  return (
    application.roles.length > 0 &&
    application.routes.length === 0 &&
    !(application.parts ?? []).some((part) => part.serving !== undefined) &&
    !roles.some(
      (role) => role.portEnvironmentName !== null || role.readiness?.kind === 'http',
    )
  );
}

/** Every role of this application, with the shorthand and the list resolved alike. */
export function applicationRoles(
  application: ManagedApplicationReleaseDeclaration,
  observation?: { deploymentId: string; environment: string },
): ResolvedApplicationRole[] {
  return resolveApplicationRoles({
    applicationId: application.id,
    entrypoint: application.entrypoint,
    roles: application.roles,
    resourceBudget: application.resourceBudget,
    exclusive: application.exclusive,
    singleInstance: application.singleInstance,
    ...(observation ? { observation } : {}),
    unit: application.runtime.unit,
    readiness: application.runtime.probe,
    handshake: application.runtime.handshake,
  });
}

export function managedRuntimeDeclaration(
  application: ManagedApplicationReleaseDeclaration,
  roles: readonly ResolvedApplicationRole[],
  probeIds?: ReadonlySet<string>,
) {
  const primary = roles[0];
  if (!primary) throw new Error('managed application must resolve at least one role');
  const primaryPackageRoot =
    primary.cwd ?? primary.packageRoot ?? application.packageRoot;
  const primaryOutputs = primary.outputs ?? application.outputs;
  const primaryInputs = primary.inputs ?? application.inputs;
  const defaultReadinessId = readinessProbeId(primary);
  const resolvedReadinessProbeId =
    probeIds && !probeIds.has(defaultReadinessId)
      ? (primary.probes?.[0]?.id ?? defaultReadinessId)
      : defaultReadinessId;
  return {
    schema: 'managed-application-runtime-declaration/v1',
    applicationId: application.id,
    componentId: application.id,
    processName: primary.processName,
    packageRoot: primaryPackageRoot,
    entrypoint: primary.entrypoint,
    artifactPaths: primaryOutputs,
    inputs: primaryInputs,
    runtime: { targetId: primary.id },
    scripts: {
      check: application.scripts.check,
      test: application.scripts.test,
      ...(application.scripts.build !== undefined
        ? { build: application.scripts.build }
        : {}),
      ...(application.scripts.lifecycle !== undefined
        ? { lifecycle: application.scripts.lifecycle }
        : {}),
    },
    /* What this application's own gates and builds need, so the node is not asked
     * to reserve for them what its heaviest build would need. */
    ...(application.resourceLimits ? { resourceLimits: application.resourceLimits } : {}),
    ...(application.gateExecution ? { gateExecution: application.gateExecution } : {}),
    readinessProbeId: resolvedReadinessProbeId,
    /*
     * Named here so the passport a running process reads describes the whole
     * application rather than only the role that happens to be first. Without
     * it a second role could learn nothing about itself from the file the
     * engine wrote for it.
     */
    roles: roles.map((role) => ({
      id: role.id,
      processName: role.processName,
      entrypoint: role.entrypoint,
      ...(role.portEnvironmentName
        ? { portEnvironmentName: role.portEnvironmentName }
        : {}),
      ...(role.unit ? { unit: role.unit } : {}),
    })),
    ...(application.stateExporter ? { stateExporter: application.stateExporter } : {}),
    shutdown: application.shutdown,
    logLifecycle: application.runtime.logLifecycle ?? DEFAULT_MANAGED_LOG_LIFECYCLE,
  } satisfies ReleaseProjectInput['managedApplicationRuntime'];
}

export function processSupervisor(
  application: ManagedApplicationReleaseDeclaration,
  roles: readonly ResolvedApplicationRole[],
  systemdDriver?: SystemdSupervisorDriver,
  observation?: { deploymentId: string; environment: string },
) {
  const runtime = application.runtime;
  const wireProjectId = deploymentProcessPrefix(application.id, observation);
  const scheduled = roles.filter((role) => role.schedule !== undefined);
  return createSystemdSupervisor({
    ...(scheduled.length > 0
      ? {
          schedules: Object.fromEntries(
            scheduled.map((role) => [
              role.processName,
              scheduledRoleBinding(
                application,
                role,
                roles[0]?.unit ?? runtime.unit ?? `${application.id}.service`,
              ),
            ]),
          ),
        }
      : {}),
    processes: Object.fromEntries(
      roles
        .filter((role) => role.schedule === undefined)
        .map((role) => {
          const effectiveLauncher = role.interpreter ?? runtime.launcher;
          const effectiveLauncherArgs = role.launcherArgs ?? runtime.launcherArgs ?? [];
          return [
            role.processName,
            {
              unit: role.unit,
              boot: {
                ...(effectiveLauncher !== undefined
                  ? { launcher: effectiveLauncher }
                  : {}),
                ...(effectiveLauncherArgs.length > 0
                  ? { launcherArgs: [...effectiveLauncherArgs] }
                  : {}),
                args: role.args ?? runtime.args,
                user: runtime.user,
                group: runtime.group,
                policy: runtime.policy,
                ...(role.handshake ? { handshake: role.handshake } : {}),
                ...(role.stopTimeoutMs !== undefined
                  ? { stopTimeoutMs: role.stopTimeoutMs }
                  : {}),
                ...(role.successExitCodes !== undefined
                  ? { successExitCodes: [...role.successExitCodes] }
                  : {}),
                logLifecycle: runtime.logLifecycle ?? DEFAULT_MANAGED_LOG_LIFECYCLE,
                nodeSockets: runtime.nodeSockets,
                nodeDirectories: runtime.nodeDirectories,
                wireServices: withWireKitProject(
                  runtime.wireServices
                    .filter(
                      (service) => service.role === undefined || service.role === role.id,
                    )
                    .map(({ role: _role, ...service }) => service),
                  wireProjectId,
                ),
                probe:
                  role.readiness ??
                  runtime.probe ??
                  (application.stateExporter !== undefined && role.primary
                    ? DEFAULT_SYSTEMD_FALLBACK_BOOT_PROBE
                    : DEFAULT_SYSTEMD_PROCESS_BOOT_PROBE),
              },
            },
          ];
        }),
    ),
    ...(systemdDriver ? { driver: systemdDriver } : {}),
  });
}

/**
 * One target per role, because reconciliation compares desired state to running
 * processes and a role that is not in the manifest is a process nobody misses.
 *
 * A role with no readiness carries no probe id: the manifest states what can be
 * verified, and listing a probe that does not exist would make the reconciler
 * wait for a verdict nothing will ever give.
 */
export function runtimeTarget(
  application: ManagedApplicationReleaseDeclaration,
  role: ResolvedApplicationRole,
  probeIds: readonly string[],
): ProductionRuntimeTarget {
  const common = {
    id: role.id,
    lifecycle: role.schedule === undefined ? 'continuous' : 'scheduled',
    criticality: 'critical',
    /* A scheduled role is judged by the record of each run, not by a probe of a process. */
    probes: role.schedule === undefined ? [...probeIds] : [],
    resourceBudget: role.resourceBudget,
  } satisfies Pick<
    Exclude<ProductionRuntimeTarget, { kind: 'static' }>,
    'id' | 'lifecycle' | 'criticality' | 'probes' | 'resourceBudget'
  >;
  return {
    ...common,
    kind: 'systemd',
    unit: role.unit,
    /*
     * No log source here. Chosen here it was `journal` while the unit appended
     * to a file, and the log slice of every managed application returned
     * systemd's own lines and none of the application's. The engine fills it
     * from the unit it generates, which is the half that is true.
     */
    operator: { app: application.id, process: role.processName },
  };
}

/** The preset's command as a plain release command, the shape a project's `commands` take. */
export function presetCommand(
  definitions: Readonly<Record<string, ReleaseCommand>>,
  ids: readonly string[],
  suffix: string,
): ReleaseCommand {
  const id = ids.find((candidate) => candidate.endsWith(suffix));
  const command = id ? definitions[id] : undefined;
  if (!command) throw new Error(`managed application preset has no ${suffix} command`);
  return {
    executable: command.executable,
    args: [...command.args],
    ...(command.cwd && command.cwd !== '.' ? { cwd: command.cwd } : {}),
    ...(command.buildResourceLimits
      ? { buildResourceLimits: { ...command.buildResourceLimits } }
      : {}),
  };
}
