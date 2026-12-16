import type { SystemdScheduleBindingInput } from '../contract/systemd-schedule.ts';
import { managedLogNamespace } from '../supervisor/systemd-boot-binding.ts';
import type { ApplicationRole, ResolvedApplicationRole } from './application-role.ts';
import type { ManagedApplicationReleaseDeclaration } from './managed-application-release-schema.ts';

type Refusal = { path: (string | number)[]; message: string };

/** What a role declares that only a process has, and why a run between two timer ticks has none. */
const PROCESS_ONLY_FIELDS: ReadonlyArray<readonly [keyof ApplicationRole, string]> = [
  ['portEnvironmentName', 'a port, and nothing listens between its runs'],
  [
    'readiness',
    'readiness, and a run proves itself by ending with code 0, which systemd records',
  ],
  ['handshake', 'a handshake, and systemd counts a `oneshot` run started when it ends'],
  [
    'exclusive',
    'an exclusive resource, and its runs never overlap: they are one `oneshot` unit',
  ],
  [
    'singleInstance',
    'single-instance switching, and its runs never overlap: they are one `oneshot` unit',
  ],
  ['dependsOn', 'dependencies, which order the drain and start of processes'],
  ['environment', 'environment, and its unit reads the deployment environment file only'],
  [
    'statePathsEnv',
    'state path variables, and its unit reads the deployment environment file only',
  ],
  ['logs', 'log files, and its output goes to the journal'],
  ['runtimeStatePaths', 'runtime state paths, which are bound to a running process'],
  ['stopTimeoutMs', 'a stop timeout, and its run has `run.timeoutMs`'],
  [
    'successExitCodes',
    'exit codes of a stop, and a run proves itself by ending with code 0',
  ],
  ['probes', 'release probes, which judge a running process'],
  [
    'previousBuildAssets',
    'assets of the previous build, which only a running server answers for',
  ],
];

/**
 * What a declaration of scheduled roles can be wrong about. A scheduled role is a systemd `oneshot`
 * service its timer starts; it has no process between its runs, so whatever is declared about a
 * running process (a port, readiness, ordering, the passport's primary process) is refused by name
 * rather than ignored.
 */
export function scheduledRoleRefusals(input: {
  roles: readonly ApplicationRole[];
  routeTargetIds: readonly string[];
}): Refusal[] {
  const refusals: Refusal[] = [];
  const scheduled = new Set(
    input.roles.filter((role) => role.schedule !== undefined).map((role) => role.id),
  );
  if (scheduled.size === 0) return refusals;
  input.roles.forEach((role, index) => {
    for (const dependency of role.dependsOn ?? [])
      if (scheduled.has(dependency) && role.schedule === undefined)
        refusals.push({
          path: ['roles', index, 'dependsOn'],
          message: `role ${role.id} depends on the scheduled role ${dependency}, which has no process to start before it`,
        });
    if (role.schedule === undefined) return;
    if (index === 0)
      refusals.push({
        path: ['roles', index, 'schedule'],
        message: `role ${role.id} is scheduled and is the application's first role, the one process its passport binds; declare a continuous role first`,
      });
    for (const [field, why] of PROCESS_ONLY_FIELDS)
      if (role[field] !== undefined)
        refusals.push({
          path: ['roles', index, field],
          message: `role ${role.id} is scheduled and declares ${why}`,
        });
  });
  for (const targetId of new Set(input.routeTargetIds))
    if (scheduled.has(targetId))
      refusals.push({
        path: ['routes'],
        message: `route target ${targetId} is a scheduled role, which listens on nothing`,
      });
  return refusals;
}

/**
 * The engine's binding of one scheduled role of a systemd application: under the application's policy,
 * with its node directories, writing into the journal namespace of `firstUnit`, the unit of the first
 * role, which is continuous and installs that namespace with the application's log lifecycle.
 */
export function scheduledRoleBinding(
  application: ManagedApplicationReleaseDeclaration,
  role: ResolvedApplicationRole,
  firstUnit: string,
): SystemdScheduleBindingInput {
  const { runtime } = application;
  if (role.schedule === undefined)
    throw new Error(`role ${role.id} is not a scheduled role of a systemd application`);
  const effectiveLauncher = role.interpreter ?? runtime.launcher;
  return {
    unit: role.unit,
    ...(effectiveLauncher !== undefined ? { launcher: effectiveLauncher } : {}),
    launcherArgs: [...(runtime.launcherArgs ?? [])],
    entrypoint: role.entrypoint,
    args: [...(role.args ?? runtime.args)],
    cwd: role.cwd ?? role.packageRoot ?? application.packageRoot,
    user: runtime.user,
    group: runtime.group,
    memoryMb: role.resourceBudget.memoryMb,
    /* systemd takes a whole percent; a budget's fraction is rounded up, never cut. */
    cpuPercent: Math.ceil(role.resourceBudget.cpuPercent),
    policy: runtime.policy,
    logNamespace: managedLogNamespace(firstUnit),
    nodeSockets: [...runtime.nodeSockets],
    nodeDirectories: [...runtime.nodeDirectories],
    run: role.schedule,
  };
}
