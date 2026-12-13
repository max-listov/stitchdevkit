import path from 'node:path';
import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import { getReleaseProcesses, type ReleaseProject } from '../contract/project.ts';
import type { DeploymentAccessRecord } from '../engine/deployment-access.ts';
import {
  ProcessActivationFailure,
  type ProcessActivationResult,
} from '../process/process-activation.ts';
import type { ProcessActivationOperationTiming } from '../process/process-activation-stop.ts';
import { type ReleaseProcessSnapshot, sameInstance } from '../process/process-binding.ts';
import {
  type ProcessDependency,
  processStopWaves,
} from '../process/process-stop-order.ts';
import { exactEnvironment } from '../runtime/generation-read.ts';
import { createRevisionBoundSystemdUnit } from '../supervisor/systemd-boot-binding.ts';
import {
  activateByTargetBindingHandoff,
  activationGroup,
} from './systemd-activation-handoff.ts';
import type {
  SystemdUnitInstallCheckpoint,
  SystemdUnitObservation,
  SystemdUnitState,
} from './systemd-host-driver.ts';
import {
  observeAll,
  observedStates,
  observeUntilReadable,
} from './systemd-observation.ts';
import { recoverSystemdActivation } from './systemd-recovery.ts';
import { assertBoundSnapshot, type SystemdRuntime } from './systemd-runtime.ts';
import {
  activateSupervisorSchedules,
  restoreSystemdSchedules,
  type SystemdScheduleCheckpoint,
} from './systemd-schedules.ts';
import type { DisruptiveSwitchPause } from './systemd-switch-pause-session.ts';

/** What a failed activation has to undo, and how far it got. */
interface Activation {
  readonly operations: ProcessActivationOperationTiming[];
  readonly mutated: string[];
  readonly lifecycleMutated: Set<string>;
  readonly installedUnits: Map<string, SystemdUnitInstallCheckpoint>;
  readonly stopProcesses: readonly ProcessDependency[];
  readonly oldProcessStops: Record<string, string>;
  interruptionStartedAt: number | null;
  currentSwitchAttempted: boolean;
  /** The deployment's barrier as it was before this activation gave it to the release's group. */
  access: DeploymentAccessRecord[] | null;
  /** The scheduled roles as they were before this activation installed the release's. */
  schedules: SystemdScheduleCheckpoint | null;
  /** Traffic switch pause held around single-instance roles already behind the switch. */
  disruptivePause: DisruptiveSwitchPause | null;
}

type Observed = Awaited<ReturnType<typeof observeAll>>;

/** The processes as the stop barrier sees them: declared dependencies plus those of live predecessors. */
export function systemdStopProcesses(
  project: ReleaseProject,
  snapshots: Readonly<Record<string, ReleaseProcessSnapshot>>,
): ProcessDependency[] {
  return getReleaseProcesses(project).map((process) => ({
    name: process.name,
    dependsOn: [
      ...new Set([
        ...(process.dependsOn ?? []),
        ...(snapshots[process.name]?.runtimeGeneration?.process.dependsOn ?? []),
      ]),
    ],
  }));
}

/** Fail-closed set of processes currently running or not proven stopped. */
function systemdRunningProcesses(
  project: ReleaseProject,
  input: Pick<ReleaseProcessActivationInput, 'before'>,
  observations: Readonly<Record<string, SystemdUnitObservation>>,
): Set<string> {
  const running = new Set<string>();
  for (const process of getReleaseProcesses(project)) {
    const observation = observations[process.name];
    if (
      input.before[process.name] !== undefined ||
      (observation !== undefined &&
        observation.state !== 'inactive' &&
        observation.state !== 'failed')
    ) {
      running.add(process.name);
    }
  }
  return running;
}

/** A process the plan leaves alone must still be the instance the plan was made against. */
function assertSkippedUnchanged(
  initial: Observed,
  input: ReleaseProcessActivationInput,
): void {
  for (const [name, action] of Object.entries(input.actions)) {
    if (action !== 'skip') continue;
    const before = input.before[name];
    const current = initial.snapshots[name];
    const binding = input.bindings[name];
    if (!before || !current || !binding || !sameInstance(before, current)) {
      throw new Error(`Skipped systemd process changed before activation: ${name}`);
    }
    assertBoundSnapshot(name, current, binding);
  }
}

/**
 * Two passes: every unit and binding is written first, then one
 * `daemon-reload` makes them all visible, and only then are processes
 * restarted. Installing a unit used to reload the manager per process —
 * a reload re-reads every unit on the host, and a project with several
 * processes paid for it once each. A failure in either pass recovers
 * the same way: installed units are restored from their checkpoints,
 * restarted processes are restarted back.
 *
 * Returns the units to restart.
 */
export async function writeSystemdUnitsAndBindings(
  runtime: SystemdRuntime,
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
  state: {
    readonly mutated: string[];
    readonly installedUnits: Map<string, SystemdUnitInstallCheckpoint>;
  },
): Promise<Array<{ name: string; unit: string }>> {
  const { driver } = runtime;
  const deferCommit = driver.commitUnits !== undefined;
  const restarting: Array<{ name: string; unit: string }> = [];
  for (const [name, action] of Object.entries(input.actions).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const processBinding = runtime.processes[name];
    const unit = processBinding?.unit;
    const binding = input.bindings[name];
    if (!unit || !binding) throw new Error(`Systemd process binding is missing: ${name}`);
    /*
     * A selective activation keeps an unselected process bound to its
     * retained release, including the exact boot unit that will restore
     * it after reboot. Installing the candidate's revision-bound unit
     * for a skipped process either mutates that proof behind the running
     * instance or (correctly) fails when the retained unit digest is
     * checked against the candidate bytes.
     */
    if (action === 'skip') continue;
    if (processBinding?.boot) {
      if (!driver.installUnit) {
        throw new Error(`Systemd driver cannot install managed unit: ${unit}`);
      }
      const desired = createRevisionBoundSystemdUnit({
        project: context.project,
        releaseSha: context.sha,
        processName: name,
        binding: processBinding,
        ...(context.issuedPorts ? { issuedPorts: context.issuedPorts } : {}),
      });
      if (!desired) throw new Error(`Managed systemd unit is missing: ${unit}`);
      state.installedUnits.set(
        name,
        await driver.installUnit(
          context,
          unit,
          binding.supervisorDefinitionSha256 ?? desired.sha256,
          { commit: deferCommit ? 'deferred' : 'now' },
        ),
      );
    }
    /* Bound means recovered: a binding written is one recovery must put back. */
    state.mutated.push(name);
    await driver.writeBinding(
      context,
      name,
      await exactEnvironment(context, name, binding),
    );
    restarting.push({ name, unit });
  }
  return restarting;
}

/** Read the units back until they are readable and prove each one is what the plan asked for. */
async function readBackAndVerify(
  runtime: SystemdRuntime,
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
  activation: Activation,
) {
  const readbackStartedAt = Date.now();
  const readback = await observeUntilReadable(
    context,
    runtime.processes,
    runtime.driver,
    activation.mutated,
  );
  const after = { ...readback.snapshots };
  for (const process of getReleaseProcesses(context.project).filter(
    (one) => input.bindings[one.name] !== undefined,
  )) {
    const name = process.name;
    const binding = input.bindings[name];
    if (!binding) throw new Error(`Process binding is missing: ${name}`);
    const checked = assertBoundSnapshot(name, after[name], binding);
    if (checked) after[name] = checked;
    if (input.actions[name] === 'skip') {
      const before = input.before[name];
      if (!before || !after[name] || !sameInstance(before, after[name])) {
        throw new Error(`Skipped systemd process changed during activation: ${name}`);
      }
    }
  }
  activation.operations.push({
    id: 'readback',
    durationMs: Date.now() - readbackStartedAt,
  });
  return { readback, after };
}

function interruptionMsOf(activation: Activation): number | null {
  return activation.interruptionStartedAt === null
    ? null
    : Date.now() - activation.interruptionStartedAt;
}

/** Undo every host mutation `activateSystemd` performed: current link, access, schedules, units. */
async function undoSystemdActivation(
  runtime: SystemdRuntime,
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
  activation: Activation,
): Promise<void> {
  if (activation.currentSwitchAttempted) {
    activation.currentSwitchAttempted = false;
    await input.restoreCurrent?.();
  }
  if (activation.access)
    await runtime.driver.restoreDeploymentAccess?.(activation.access);
  if (activation.schedules && runtime.driver.schedules)
    await restoreSystemdSchedules({
      stateRoot: context.stateRoot,
      checkpoint: activation.schedules,
      host: runtime.driver.schedules,
    });
  await recoverSystemdActivation(
    runtime,
    context,
    input,
    activation.mutated,
    activation.lifecycleMutated,
    activation.installedUnits,
    activation.stopProcesses,
  );
}

/** What a failed activation leaves: recovered if recovery worked, unknown if it did not. */
async function failedActivation(
  runtime: SystemdRuntime,
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
  activation: Activation,
  error: unknown,
): Promise<ProcessActivationFailure> {
  const { processes, driver } = runtime;
  let failureStates: Record<string, SystemdUnitState> = Object.fromEntries(
    Object.keys(processes).map((name) => [name, 'unknown']),
  );
  try {
    failureStates = observedStates(
      (await observeAll(context, processes, driver)).observations,
    );
  } catch {
    // tolerates: a failed observation after a failed activation; the states stay explicitly unknown, which is not a claim that a unit is absent.
  }
  let result: ProcessActivationResult;
  try {
    await undoSystemdActivation(runtime, context, input, activation);
    await activation.disruptivePause?.resumeAfterRecovery();
    const trafficPauses = activation.disruptivePause?.records ?? [];
    const pausedGeneration: Pick<ProcessActivationResult, 'servingGeneration'> =
      activation.disruptivePause ? { servingGeneration: 'previous' } : {};
    result = {
      actions: input.actions,
      after: (await observeAll(context, processes, driver)).snapshots,
      observation: 'complete',
      supervisorStates: failureStates,
      operations: activation.operations,
      ...pausedGeneration,
      ...(trafficPauses.length > 0
        ? {
            timeline: {
              targetReadyAt: null,
              trafficSwitches: [],
              trafficPauses: [...trafficPauses],
              oldProcessStops: activation.oldProcessStops,
            },
          }
        : {}),
      interruptionMs: interruptionMsOf(activation),
    };
  } catch {
    try {
      await activation.disruptivePause?.resumeAfterRecovery();
    } catch {
      // tolerates: best-effort unpause so recovery failure never leaves a traffic switch paused.
    }
    const failedPausedGeneration: Pick<ProcessActivationResult, 'servingGeneration'> =
      activation.disruptivePause ? { servingGeneration: 'unknown' } : {};
    result = {
      actions: input.actions,
      after: {},
      observation: 'unknown',
      supervisorStates: failureStates,
      operations: activation.operations,
      ...failedPausedGeneration,
      interruptionMs: interruptionMsOf(activation),
    };
  }
  return new ProcessActivationFailure('systemd activation failed', result, {
    cause: error,
  });
}

export async function activateSystemd(
  runtime: SystemdRuntime,
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
): Promise<ProcessActivationResult> {
  const { processes, driver } = runtime;
  const operations: ProcessActivationOperationTiming[] = [];
  const inspectStartedAt = Date.now();
  const initial = await observeAll(context, processes, driver);
  for (const [name, value] of Object.entries(initial.snapshots)) {
    if (value.releaseSha !== context.sha && !value.definitionCanonical)
      throw new Error(
        `Historical systemd boot definition is unproven: ${name} differs from its recorded generation in ${(initial.definitionMismatches[name] ?? []).join(', ') || 'its boot definition'}; restart the unit of ${name} on its current release so it runs its recorded definition, then release again`,
      );
  }
  const stopProcesses = systemdStopProcesses(context.project, initial.snapshots);
  const running = systemdRunningProcesses(context.project, input, initial.observations);
  const mutatingNames = Object.entries(input.actions)
    .filter(([, action]) => action !== 'skip')
    .map(([name]) => name)
    .sort();
  const stopWaves = processStopWaves(stopProcesses, new Set(mutatingNames), running);
  operations.push({ id: 'inspect', durationMs: Date.now() - inspectStartedAt });

  if (input.targetBindingStrategy === 'zero-downtime' && mutatingNames.length > 0) {
    assertSkippedUnchanged(initial, input);
    const firstAdoptions = mutatingNames.filter((name) => {
      const obs = initial.observations[name];
      return (
        initial.snapshots[name] === undefined &&
        obs !== undefined &&
        obs.state !== 'inactive' &&
        obs.state !== 'failed'
      );
    });
    if (firstAdoptions.length > 0) {
      throw new Error(
        `Zero-downtime activation cannot adopt unbound systemd units: ${firstAdoptions.join(', ')}; use the explicit disruptive strategy for the first canonical reconcile`,
      );
    }
    const anyLiveMutating = mutatingNames.some((name) => {
      const obs = initial.observations[name];
      return (
        input.before[name] !== undefined ||
        (obs !== undefined && obs.state !== 'inactive' && obs.state !== 'failed')
      );
    });
    if (anyLiveMutating) {
      return await activateByTargetBindingHandoff(runtime, context, input, mutatingNames);
    }
  }

  const activation: Activation = {
    operations,
    mutated: [],
    lifecycleMutated: new Set(),
    installedUnits: new Map(),
    stopProcesses,
    oldProcessStops: {},
    interruptionStartedAt: null,
    currentSwitchAttempted: false,
    access: null,
    schedules: null,
    disruptivePause: null,
  };
  try {
    assertSkippedUnchanged(initial, input);
    operations.push({ id: 'delete', durationMs: 0 });
    const mutationStartedAt = Date.now();
    await writeSystemdUnitsAndBindings(runtime, context, input, activation);
    await driver.commitUnits?.([...activation.installedUnits.values()]);
    const hadAnyLiveMutating = mutatingNames.some((name) => {
      const obs = initial.observations[name];
      return (
        input.before[name] !== undefined ||
        (obs !== undefined && obs.state !== 'inactive')
      );
    });
    if (hadAnyLiveMutating && runtime.targetBindingHandoff?.prepareDisruptivePause) {
      activation.disruptivePause =
        await runtime.targetBindingHandoff.prepareDisruptivePause(
          context,
          input,
          runtime,
        );
      await activation.disruptivePause?.pause();
    }
    for (const wave of stopWaves) {
      for (const name of wave) {
        const unit = processes[name]?.unit;
        if (!unit) throw new Error(`Systemd process binding is missing: ${name}`);
        const initialObservation = initial.observations[name];
        if (
          input.before[name] !== undefined ||
          (initialObservation !== undefined && initialObservation.state !== 'inactive')
        ) {
          activation.lifecycleMutated.add(name);
          if (activation.interruptionStartedAt === null)
            activation.interruptionStartedAt = Date.now();
          await driver.stop(unit);
          activation.oldProcessStops[name] = new Date().toISOString();
        }
      }
    }
    /*
     * The previous units are stopped and the next have not started: the deployment's barrier
     * changes hands here, and only here, so a rehearsal never takes it from a serving release and
     * a rollback gives it back to the release it returns to.
     */
    const group = await activationGroup(runtime, context, input);
    if (group !== null)
      activation.access =
        (await runtime.driver.adoptDeploymentAccess?.(
          path.dirname(context.currentLink),
          group,
          context.project.deploymentReaders,
          context.project.webServerTraversal === 'state'
            ? { stateReaders: context.project.deploymentReaders }
            : undefined,
        )) ?? null;
    if (activation.mutated.length > 0) {
      await input.beforeCandidateStart?.(activation.mutated);
    }
    for (const wave of [...stopWaves].reverse()) {
      for (const name of wave) {
        const unit = processes[name]?.unit;
        if (!unit) throw new Error(`Systemd process binding is missing: ${name}`);
        activation.lifecycleMutated.add(name);
        if (hadAnyLiveMutating && activation.interruptionStartedAt === null)
          activation.interruptionStartedAt = Date.now();
        if (driver.start) {
          await driver.start(unit);
        } else {
          await driver.restart(unit);
        }
      }
    }
    operations.push({ id: 'start-reload', durationMs: Date.now() - mutationStartedAt });
    const { readback, after } = await readBackAndVerify(
      runtime,
      context,
      input,
      activation,
    );
    /*
     * The processes run the release; its scheduled roles are installed and armed now, and a run of
     * one in progress ends on the code it started with.
     */
    activation.schedules = await activateSupervisorSchedules(
      runtime.schedules,
      driver.schedules,
      context,
    );
    if (!input.sameRelease) {
      activation.currentSwitchAttempted = true;
      await input.switchCurrent();
    }
    await activation.disruptivePause?.resume();
    input.onRollbackActivation?.(() =>
      undoSystemdActivation(runtime, context, input, activation),
    );
    operations.push({ id: 'save', durationMs: 0 });
    const trafficPauses = activation.disruptivePause?.records ?? [];
    return {
      actions: input.actions,
      after,
      observation: 'complete',
      supervisorStates: observedStates(readback.observations),
      operations,
      ...(trafficPauses.length > 0
        ? {
            timeline: {
              targetReadyAt: new Date().toISOString(),
              trafficSwitches: [],
              trafficPauses: [...trafficPauses],
              oldProcessStops: activation.oldProcessStops,
            },
          }
        : {}),
      interruptionMs: hadAnyLiveMutating ? interruptionMsOf(activation) : 0,
    } satisfies ProcessActivationResult;
  } catch (error) {
    throw await failedActivation(runtime, context, input, activation, error);
  }
}
