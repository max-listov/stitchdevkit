import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import {
  ProcessActivationFailure,
  type ProcessActivationResult,
} from '../process/process-activation.ts';
import type { ProcessActivationOperationTiming } from '../process/process-activation-stop.ts';
import { sameInstance } from '../process/process-binding.ts';
import {
  exactEnvironment,
  hasAuthenticatedPriorReleasePrefix,
} from '../runtime/generation-read.ts';
import { createRevisionBoundSystemdUnit } from '../supervisor/systemd-boot-binding.ts';
import type {
  SystemdUnitInstallCheckpoint,
  SystemdUnitState,
} from './systemd-host-driver.ts';
import {
  observeAll,
  observedStates,
  observeUntilReadable,
} from './systemd-observation.ts';
import { recoverSystemdActivation } from './systemd-recovery.ts';
import { assertBoundSnapshot, type SystemdRuntime } from './systemd-runtime.ts';

/** What a failed activation has to undo, and how far it got. */
interface Activation {
  readonly operations: ProcessActivationOperationTiming[];
  readonly mutated: string[];
  readonly installedUnits: Map<string, SystemdUnitInstallCheckpoint>;
  interruptionStartedAt: number | null;
  currentSwitchAttempted: boolean;
}

type Observed = Awaited<ReturnType<typeof observeAll>>;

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
async function writeUnitsAndBindings(
  runtime: SystemdRuntime,
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
  activation: Activation,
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
      const allowPriorManifestKey = await hasAuthenticatedPriorReleasePrefix(
        name,
        binding,
      );
      const desired = createRevisionBoundSystemdUnit({
        project: context.project,
        releaseSha: context.sha,
        processName: name,
        binding: processBinding,
        ...(context.issuedPorts ? { issuedPorts: context.issuedPorts } : {}),
        ...(allowPriorManifestKey ? { allowPriorManifestKey: true } : {}),
      });
      if (!desired) throw new Error(`Managed systemd unit is missing: ${unit}`);
      activation.installedUnits.set(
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
    activation.mutated.push(name);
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
    if (activation.currentSwitchAttempted) await input.restoreCurrent?.();
    await recoverSystemdActivation(
      runtime,
      context,
      input,
      activation.mutated,
      activation.installedUnits,
    );
    result = {
      actions: input.actions,
      after: (await observeAll(context, processes, driver)).snapshots,
      observation: 'complete',
      supervisorStates: failureStates,
      operations: activation.operations,
      interruptionMs: interruptionMsOf(activation),
    };
  } catch {
    result = {
      actions: input.actions,
      after: {},
      observation: 'unknown',
      supervisorStates: failureStates,
      operations: activation.operations,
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
  if (
    input.targetBindingStrategy === 'zero-downtime' &&
    Object.values(input.actions).some((action) => action !== 'skip')
  ) {
    throw new Error(
      'systemd restart activation is disruptive; use an explicit generation handoff supervisor for zero-downtime activation',
    );
  }
  const operations: ProcessActivationOperationTiming[] = [];
  const inspectStartedAt = Date.now();
  const initial = await observeAll(context, processes, driver);
  for (const [name, value] of Object.entries(initial.snapshots)) {
    if (value.releaseSha !== context.sha && !value.definitionCanonical)
      throw new Error(
        `Historical systemd boot definition is unproven: ${name} differs from its recorded generation in ${(initial.definitionMismatches[name] ?? []).join(', ') || 'its boot definition'}; restart the unit of ${name} on its current release so it runs its recorded definition, then release again`,
      );
  }
  operations.push({ id: 'inspect', durationMs: Date.now() - inspectStartedAt });
  const activation: Activation = {
    operations,
    mutated: [],
    installedUnits: new Map(),
    interruptionStartedAt: null,
    currentSwitchAttempted: false,
  };
  try {
    assertSkippedUnchanged(initial, input);
    operations.push({ id: 'delete', durationMs: 0 });
    const mutationStartedAt = Date.now();
    const restarting = await writeUnitsAndBindings(runtime, context, input, activation);
    await driver.commitUnits?.([...activation.installedUnits.values()]);
    for (const { name, unit } of restarting) {
      const initialObservation = initial.observations[name];
      if (
        input.before[name] !== undefined ||
        (initialObservation !== undefined && initialObservation.state !== 'inactive')
      ) {
        if (activation.interruptionStartedAt === null)
          activation.interruptionStartedAt = Date.now();
        await driver.stop(unit);
      }
    }
    if (activation.mutated.length > 0) {
      await input.beforeCandidateStart?.(activation.mutated);
    }
    for (const { unit } of restarting) {
      if (activation.interruptionStartedAt === null)
        activation.interruptionStartedAt = Date.now();
      if (driver.start) {
        await driver.start(unit);
      } else {
        await driver.restart(unit);
      }
    }
    operations.push({ id: 'start-reload', durationMs: Date.now() - mutationStartedAt });
    const { readback, after } = await readBackAndVerify(
      runtime,
      context,
      input,
      activation,
    );
    if (!input.sameRelease) {
      activation.currentSwitchAttempted = true;
      await input.switchCurrent();
    }
    operations.push({ id: 'save', durationMs: 0 });
    return {
      actions: input.actions,
      after,
      observation: 'complete',
      supervisorStates: observedStates(readback.observations),
      operations,
      interruptionMs: interruptionMsOf(activation),
    } satisfies ProcessActivationResult;
  } catch (error) {
    throw await failedActivation(runtime, context, input, activation, error);
  }
}
