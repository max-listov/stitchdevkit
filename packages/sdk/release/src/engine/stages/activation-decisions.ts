import { assertExactKeys } from '../../process/process-activation.ts';
import type { ReleaseProcessBinding } from '../../process/process-binding.ts';
import { createReleaseLayout, pathExists } from '../layout.ts';
import { readReleaseMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import type { ActivationAdmission } from './activation-admission.ts';
import { deriveObservedBindings } from './activation-bindings.ts';
import type { ActivationProcessState } from './activation-process-state.ts';

/** What the supervisor will do to each process, and whether any of them changes the target it serves. */
type ActivationDecisions = Awaited<
  ReturnType<ReleaseOptions['project']['processSupervisor']['plan']>
>;

interface ActivationActions {
  decisions: ActivationDecisions;
  actions: Record<string, ActivationDecisions[string]['action']>;
  targetBindingChange: boolean;
}

/** Asks the supervisor for its plan and holds it to the selection: nothing unselected is mutated. */
export async function planActivationActions(
  options: ReleaseOptions,
  admission: ActivationAdmission,
  state: ActivationProcessState,
  bindings: Record<string, ReleaseProcessBinding>,
): Promise<ActivationActions> {
  const { allNames, selected, selectedProcesses, sameRelease, previouslyVerified } =
    admission;
  const { before } = state;
  const decisions = await options.project.processSupervisor.plan(state.processContext, {
    sameRelease,
    previouslyVerified,
    selectedProcesses,
    bindings,
  });
  assertExactKeys('Process decision', allNames, decisions);
  const actions = Object.fromEntries(
    Object.entries(decisions).map(([name, decision]) => [name, decision.action]),
  );
  assertExactKeys('Process action', allNames, actions);
  for (const name of allNames) {
    const action = actions[name];
    if (!action) throw new Error(`Process action is missing: ${name}`);
    if (!selected.has(name) && action !== 'skip') {
      throw new Error(`Unselected process was planned for mutation: ${name}`);
    }
    if (selected.has(name) && action === 'skip' && !(sameRelease && previouslyVerified)) {
      throw new Error(`Selected process cannot skip a new activation: ${name}`);
    }
  }
  const targetBindingChange = selectedProcesses.some((name) => {
    const observedSha = before[name]?.releaseSha;
    const intendedSha = bindings[name]?.sha;
    return (
      actions[name] === 'reconcile' &&
      (decisions[name]?.reason === 'target-binding-change' ||
        (decisions[name]?.reason === 'definition-drift' && before[name] === undefined) ||
        (observedSha !== null &&
          observedSha !== undefined &&
          intendedSha !== undefined &&
          observedSha !== intendedSha))
    );
  });
  return { decisions, actions, targetBindingChange };
}

/**
 * The bindings the processes have before the activation: what the serving release recorded, and for
 * any process running something it did not record, what is observed of it.
 */
export async function recordPreviousBindings(
  options: ReleaseOptions,
  admission: ActivationAdmission,
  state: ActivationProcessState,
): Promise<Record<string, ReleaseProcessBinding>> {
  const { activeSha, processOutputs } = admission;
  const recordedBefore =
    activeSha &&
    (await pathExists(createReleaseLayout({ ...options, sha: activeSha }).metadataPath))
      ? ((await readReleaseMetadata(createReleaseLayout({ ...options, sha: activeSha })))
          .processActivation?.bindings ?? {})
      : {};
  const previousBindings = { ...recordedBefore };
  const uncaptured = Object.fromEntries(
    Object.entries(state.before).filter(([name, snapshot]) => {
      const recorded = recordedBefore[name];
      return (
        !recorded ||
        recorded.sha !== snapshot.releaseSha ||
        recorded.releaseRoot !== snapshot.releaseRoot
      );
    }),
  );
  Object.assign(
    previousBindings,
    await deriveObservedBindings({ options, snapshots: uncaptured, processOutputs }),
  );
  return previousBindings;
}

/** A change of the target a process serves is allowed only as far as the strategy declared for it. */
export function assertTargetBindingPolicy(
  options: ReleaseOptions,
  admission: ActivationAdmission,
  targetBindingChange: boolean,
): void {
  const { targetBindingStrategy } = admission;
  if (
    targetBindingChange &&
    targetBindingStrategy === 'zero-downtime' &&
    options.project.processSupervisor.capabilities?.targetBindingHandoff !== true
  ) {
    throw new Error(
      'Process supervisor cannot safely overlap a target-binding change; activation refused before symlink or process mutation',
    );
  }
  if (targetBindingChange && targetBindingStrategy === 'disruptive') {
    console.warn(
      '⚠ disruptive target-binding activation: service interruption is allowed and will be measured',
    );
  }
}
