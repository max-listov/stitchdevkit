import path from 'node:path';
import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import type { DeploymentAccessRecord } from '../engine/deployment-access.ts';
import type { ProcessActivationResult } from '../process/process-activation.ts';
import type { SystemdRuntime } from './systemd-runtime.ts';
import {
  activateSupervisorSchedules,
  restoreSystemdSchedules,
} from './systemd-schedules.ts';

/**
 * The group the deployment admits once this activation is done: that of the units it leaves
 * running and of its scheduled roles, read from the unit files of the releases they run. `null`
 * when no unit is the engine's (units declared without `boot` are the operator's, and so is their
 * access).
 */
export async function activationGroup(
  runtime: SystemdRuntime,
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
): Promise<number | null> {
  const units = Object.entries(runtime.processes).flatMap(([name, binding]) =>
    binding.boot
      ? [
          {
            unit: binding.unit,
            releaseRoot:
              input.actions[name] === 'skip'
                ? (input.bindings[name]?.releaseRoot ?? context.releaseRoot)
                : context.releaseRoot,
          },
        ]
      : [],
  );
  for (const binding of Object.values(runtime.schedules))
    units.push({ unit: binding.unit, releaseRoot: context.releaseRoot });
  if (units.length === 0 || !runtime.driver.deploymentGroup) return null;
  return await runtime.driver.deploymentGroup(units);
}

/** The group of the units serving before a handoff, from the releases they run. */
async function predecessorGroup(
  runtime: SystemdRuntime,
  input: ReleaseProcessActivationInput,
): Promise<number | null> {
  const units = Object.entries(runtime.processes).flatMap(([name, binding]) => {
    const releaseRoot = input.before[name]?.releaseRoot;
    return binding.boot && releaseRoot ? [{ unit: binding.unit, releaseRoot }] : [];
  });
  if (units.length === 0 || !runtime.driver.deploymentGroup) return null;
  return await runtime.driver.deploymentGroup(units);
}

/**
 * A zero-downtime activation of live units: the supervisor's handoff starts the release beside
 * the serving units. The deployment's barrier must admit both while they overlap, and the
 * scheduled roles, which have no process to hand off, are installed first; a handoff that fails
 * gives both back.
 */
export async function activateByTargetBindingHandoff(
  runtime: SystemdRuntime,
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
  mutatingNames: readonly string[],
): Promise<ProcessActivationResult> {
  const { processes } = runtime;
  if (!runtime.targetBindingHandoff) {
    throw new Error(
      'systemd restart activation is disruptive; use an explicit generation handoff supervisor for zero-downtime activation',
    );
  }
  /*
   * The predecessor keeps running through a handoff, so the deployment's barrier must admit
   * both: a release whose units run as another group is activated disruptively.
   */
  const group = await activationGroup(runtime, context, input);
  let access: DeploymentAccessRecord[] | null = null;
  if (group !== null) {
    const predecessor = await predecessorGroup(runtime, input);
    if (predecessor !== null && predecessor !== group) {
      const serving = mutatingNames.map((name) => processes[name]?.unit ?? name);
      throw new Error(
        `deployment-group-changes-under-handoff: the serving units (${serving.join(', ')}) run as gid ${predecessor} and the release's as gid ${group}; the deployment admits one group at a time and a handoff keeps the serving units running, so stop them (systemctl stop ${serving.join(' ')}) before this release is activated`,
      );
    }
    access =
      (await runtime.driver.adoptDeploymentAccess?.(
        path.dirname(context.currentLink),
        group,
        context.project.deploymentReaders,
        context.project.webServerTraversal === 'state'
          ? { stateReaders: context.project.deploymentReaders }
          : undefined,
      )) ?? null;
  }
  /* The scheduled roles run no process to hand off: they are installed before the handoff. */
  const schedules = await activateSupervisorSchedules(
    runtime.schedules,
    runtime.driver.schedules,
    context,
  );
  const handoffResult = await runtime
    .targetBindingHandoff(context, input, runtime)
    .catch(async (error: unknown) => {
      /* The handoff left the serving units as they were: the barrier goes back with them. */
      if (access) await runtime.driver.restoreDeploymentAccess?.(access);
      if (schedules && runtime.driver.schedules)
        await restoreSystemdSchedules({
          stateRoot: context.stateRoot,
          checkpoint: schedules,
          host: runtime.driver.schedules,
        });
      throw error;
    });
  if (
    handoffResult.handoff?.mode !== 'target-binding' &&
    handoffResult.handoff?.mode !== 'switch-pause'
  ) {
    throw new Error('systemd target-binding handoff returned no lifecycle evidence');
  }
  return handoffResult;
}
