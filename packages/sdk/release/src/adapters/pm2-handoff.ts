import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import type { Pm2TemporaryProcessCapabilities } from '../process/pm2-temporary-process-contract.ts';
import {
  ProcessActivationFailure,
  type ProcessActivationResult,
} from '../process/process-activation.ts';
import type { ReleaseProcessSnapshot } from '../process/process-binding.ts';
import { createPm2TemporaryProcessTracker } from './pm2-handoff-temporary.ts';

export type Pm2TrafficGeneration = 'previous' | 'candidate' | 'final' | 'unknown';

export interface Pm2TargetBindingHandoffContext {
  process: ReleaseProcessContext;
  activation: ReleaseProcessActivationInput;
  /** Canonically sorted distinct SHAs in the previously serving process set. */
  previousShas: readonly string[];
  targetSha: string;
  candidateSnapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
  finalSnapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
  restoredPreviousSnapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
}

/**
 * Infrastructure capabilities that DevKit cannot infer from PM2 alone.
 *
 * Generation names, ports and the traffic router remain project configuration.
 * DevKit owns the lifecycle ordering, exact-target proof and recovery semantics.
 */
export interface Pm2TargetBindingHandoffCapabilities {
  /** Explicit instrumentation of the physical registrations created by this adapter. */
  temporaryProcesses?: Pm2TemporaryProcessCapabilities<Pm2TargetBindingHandoffContext>;
  startCandidate(context: Pm2TargetBindingHandoffContext): Promise<void>;
  inspectCandidate(
    context: Pm2TargetBindingHandoffContext,
  ): Promise<Record<string, ReleaseProcessSnapshot>>;
  assertCandidateReady(context: Pm2TargetBindingHandoffContext): Promise<void>;
  /** Optional project-owned cache/JIT warmup. Always runs before traffic switch. */
  warmCandidate?(context: Pm2TargetBindingHandoffContext): Promise<void>;
  switchTrafficToCandidate(context: Pm2TargetBindingHandoffContext): Promise<void>;
  observeTraffic(context: Pm2TargetBindingHandoffContext): Promise<Pm2TrafficGeneration>;
  assertServing(
    context: Pm2TargetBindingHandoffContext,
    generation: 'previous' | 'candidate' | 'final',
  ): Promise<void>;
  stopPrevious(context: Pm2TargetBindingHandoffContext): Promise<void>;
  /** Recreate the exact previous canonical registrations after they were stopped. */
  restorePrevious(context: Pm2TargetBindingHandoffContext): Promise<void>;
  inspectPrevious(
    context: Pm2TargetBindingHandoffContext,
  ): Promise<Record<string, ReleaseProcessSnapshot>>;
  assertPreviousReady(context: Pm2TargetBindingHandoffContext): Promise<void>;
  /** Start the declared canonical PM2 registration while candidate traffic continues. */
  startFinal(context: Pm2TargetBindingHandoffContext): Promise<void>;
  inspectFinal(
    context: Pm2TargetBindingHandoffContext,
  ): Promise<Record<string, ReleaseProcessSnapshot>>;
  assertFinalReady(context: Pm2TargetBindingHandoffContext): Promise<void>;
  warmFinal?(context: Pm2TargetBindingHandoffContext): Promise<void>;
  switchTrafficToFinal(context: Pm2TargetBindingHandoffContext): Promise<void>;
  restoreTraffic(context: Pm2TargetBindingHandoffContext): Promise<void>;
  cleanupCandidate(context: Pm2TargetBindingHandoffContext): Promise<void>;
  cleanupFinal(context: Pm2TargetBindingHandoffContext): Promise<void>;
}

function distinctSnapshotShas(
  label: string,
  snapshots: Record<string, ReleaseProcessSnapshot>,
): string[] {
  const values = [
    ...new Set(Object.values(snapshots).map(({ releaseSha }) => releaseSha)),
  ].sort();
  if (values.length === 0) throw new Error(`${label} is empty`);
  return values;
}

function exactBindingSha(input: ReleaseProcessActivationInput): string {
  const values = new Set(
    Object.entries(input.bindings).flatMap(([name, binding]) =>
      input.actions[name] === 'skip' ? [] : [binding.sha],
    ),
  );
  if (values.size !== 1)
    throw new Error('Mutated target process bindings span multiple release SHAs');
  const [sha] = values;
  if (!sha) throw new Error('Mutated target process bindings are empty');
  return sha;
}

function assertExactTarget(
  input: ReleaseProcessActivationInput,
  snapshots: Record<string, ReleaseProcessSnapshot>,
): void {
  const expectedNames = Object.keys(input.actions).sort();
  const actualNames = Object.keys(snapshots).sort();
  if (
    expectedNames.length !== actualNames.length ||
    expectedNames.some((name, index) => name !== actualNames[index])
  ) {
    throw new Error(`Target snapshot keys differ: ${actualNames.join(', ')}`);
  }
  for (const name of expectedNames) {
    const snapshot = snapshots[name];
    const binding = input.bindings[name];
    if (!snapshot || !binding) throw new Error(`Target snapshot is missing: ${name}`);
    if (input.actions[name] === 'skip') {
      const previous = input.before[name];
      if (
        !previous ||
        previous.pid !== snapshot.pid ||
        previous.restartCount !== snapshot.restartCount ||
        previous.startedAt !== snapshot.startedAt
      ) {
        throw new Error(`Skipped process changed during target start: ${name}`);
      }
      continue;
    }
    if (
      snapshot.status !== 'online' ||
      !snapshot.definitionCanonical ||
      snapshot.releaseSha !== binding.sha ||
      snapshot.releaseRoot !== binding.releaseRoot
    ) {
      throw new Error(`Target process differs from its exact binding: ${name}`);
    }
  }
}

function assertExactPrevious(
  input: ReleaseProcessActivationInput,
  snapshots: Record<string, ReleaseProcessSnapshot>,
): void {
  const expectedNames = Object.keys(input.before).sort();
  const actualNames = Object.keys(snapshots).sort();
  if (
    expectedNames.length !== actualNames.length ||
    expectedNames.some((name, index) => name !== actualNames[index])
  ) {
    throw new Error(`Restored previous snapshot keys differ: ${actualNames.join(', ')}`);
  }
  for (const name of expectedNames) {
    const expected = input.before[name];
    const snapshot = snapshots[name];
    if (
      !expected ||
      !snapshot ||
      snapshot.status !== 'online' ||
      !snapshot.definitionCanonical ||
      snapshot.releaseSha !== expected.releaseSha ||
      snapshot.releaseRoot !== expected.releaseRoot
    ) {
      throw new Error(`Restored process differs from its previous binding: ${name}`);
    }
  }
}

/**
 * Build the strict callback accepted by `createPm2Supervisor`.
 *
 * The callback is deliberately orchestration, not a PM2 command generator: PM2
 * cannot reveal generation ports or atomically switch an external traffic router.
 */
export function createPm2TargetBindingHandoff(
  capabilities: Pm2TargetBindingHandoffCapabilities,
): (
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
) => Promise<ProcessActivationResult> {
  return async (process, activation) => {
    const previousShas = distinctSnapshotShas(
      'Previous process serving set',
      activation.before,
    );
    const targetSha = exactBindingSha(activation);
    let candidateSnapshots: Record<string, ReleaseProcessSnapshot> = {};
    let finalSnapshots: Record<string, ReleaseProcessSnapshot> = {};
    let restoredPreviousSnapshots: Record<string, ReleaseProcessSnapshot> = {};
    const handoffContext = (): Pm2TargetBindingHandoffContext => ({
      process,
      activation,
      previousShas,
      targetSha,
      candidateSnapshots,
      finalSnapshots,
      restoredPreviousSnapshots,
    });
    let candidateStarted = false;
    let finalStarted = false;
    let previousStopped = false;
    let currentSwitched = false;
    let targetReadyAt: string | null = null;
    const trafficSwitches: Array<{
      generation: 'candidate' | 'final';
      observedAt: string;
    }> = [];
    const oldProcessStops: Record<string, string> = {};
    let temporary: ReturnType<typeof createPm2TemporaryProcessTracker> | undefined;
    const checkpointTemporary = async () => {
      await activation.checkpoint?.({
        actions: activation.actions,
        after: activation.before,
        observation: 'unknown',
        temporaryProcesses: temporary?.evidence(),
      });
    };

    /*
     * The tracker has written a reading that failed as `unavailable`, and that is what the history
     * and its reconciliation read. A failed reading therefore neither skips the cleanup still owed
     * nor takes down a final generation that already serves; it comes back to the caller to report.
     */
    const retireCandidate = async (): Promise<unknown[]> => {
      const unread: unknown[] = [];
      await temporary?.observe('before-cleanup').catch((error) => unread.push(error));
      await capabilities.cleanupCandidate(handoffContext());
      await temporary?.observe('retired').catch((error) => unread.push(error));
      return unread;
    };

    try {
      if (capabilities.temporaryProcesses) {
        if (!activation.checkpoint)
          throw new Error('temporary-pm2-checkpoint-unavailable');
        temporary = createPm2TemporaryProcessTracker({
          process,
          activation,
          capabilities: capabilities.temporaryProcesses,
          context: handoffContext,
          checkpoint: checkpointTemporary,
        });
        await temporary.observe('before-start');
      }
      candidateStarted = true;
      await capabilities.startCandidate(handoffContext());
      await temporary?.observe('active');
      candidateSnapshots = await capabilities.inspectCandidate(handoffContext());
      assertExactTarget(activation, candidateSnapshots);
      await capabilities.assertCandidateReady(handoffContext());
      await capabilities.warmCandidate?.(handoffContext());
      targetReadyAt = new Date().toISOString();
      await capabilities.switchTrafficToCandidate(handoffContext());
      if ((await capabilities.observeTraffic(handoffContext())) !== 'candidate') {
        throw new Error('Traffic router did not bind the candidate generation');
      }
      await capabilities.assertServing(handoffContext(), 'candidate');
      trafficSwitches.push({
        generation: 'candidate',
        observedAt: new Date().toISOString(),
      });
      await activation.switchCurrent();
      currentSwitched = true;
      previousStopped = true;
      await capabilities.stopPrevious(handoffContext());
      const previousStoppedAt = new Date().toISOString();
      for (const name of Object.keys(activation.before).sort()) {
        oldProcessStops[name] = previousStoppedAt;
      }
      const mutatedNames = Object.entries(activation.actions)
        .filter(([, action]) => action !== 'skip')
        .map(([name]) => name)
        .sort();
      if (mutatedNames.length > 0) {
        await activation.beforeCandidateStart?.(mutatedNames);
      }
      finalStarted = true;
      await capabilities.startFinal(handoffContext());
      finalSnapshots = await capabilities.inspectFinal(handoffContext());
      assertExactTarget(activation, finalSnapshots);
      await capabilities.assertFinalReady(handoffContext());
      await capabilities.warmFinal?.(handoffContext());
      await capabilities.switchTrafficToFinal(handoffContext());
      if ((await capabilities.observeTraffic(handoffContext())) !== 'final') {
        throw new Error('Traffic router did not bind the final canonical generation');
      }
      await capabilities.assertServing(handoffContext(), 'final');
      trafficSwitches.push({
        generation: 'final',
        observedAt: new Date().toISOString(),
      });
      for (const unread of await retireCandidate()) {
        console.error(
          `⚠ temporary PM2 evidence is unavailable: ${unread instanceof Error ? unread.message : String(unread)}`,
        );
      }
      return {
        actions: activation.actions,
        after: finalSnapshots,
        observation: 'complete',
        servingGeneration: 'target',
        interruptionMs: 0,
        temporaryProcesses: temporary?.evidence(),
        timeline: { targetReadyAt, trafficSwitches, oldProcessStops },
        handoff: {
          mode: 'target-binding',
          previousShas,
          targetSha,
          states: [
            'old-serving',
            'target-starting',
            'target-ready',
            'traffic-switched',
            'old-stopped',
          ],
        },
      };
    } catch (error) {
      let servingGeneration: Pm2TrafficGeneration = 'unknown';
      const recoveryErrors: unknown[] = [];
      try {
        servingGeneration = await capabilities.observeTraffic(handoffContext());
        if (
          (servingGeneration === 'candidate' || servingGeneration === 'final') &&
          !trafficSwitches.some(({ generation }) => generation === servingGeneration)
        ) {
          trafficSwitches.push({
            generation: servingGeneration,
            observedAt: new Date().toISOString(),
          });
        }
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
      if (previousStopped) {
        if (currentSwitched) {
          try {
            if (!activation.restoreCurrent) {
              throw new Error(
                'Release engine supplied no current-link restore capability',
              );
            }
            await activation.restoreCurrent();
            currentSwitched = false;
          } catch (recoveryError) {
            recoveryErrors.push(recoveryError);
          }
        }
        if (finalStarted) {
          try {
            await capabilities.cleanupFinal(handoffContext());
            finalStarted = false;
          } catch (recoveryError) {
            recoveryErrors.push(recoveryError);
          }
        }
        try {
          await capabilities.restorePrevious(handoffContext());
          restoredPreviousSnapshots = await capabilities.inspectPrevious(
            handoffContext(),
          );
          assertExactPrevious(activation, restoredPreviousSnapshots);
          await capabilities.assertPreviousReady(handoffContext());
          await capabilities.restoreTraffic(handoffContext());
          servingGeneration = await capabilities.observeTraffic(handoffContext());
          if (servingGeneration !== 'previous') {
            throw new Error('Traffic router did not restore the previous serving set');
          }
        } catch (recoveryError) {
          servingGeneration = 'unknown';
          recoveryErrors.push(recoveryError);
        }
      }
      if (!previousStopped && servingGeneration !== 'previous') {
        try {
          await capabilities.restoreTraffic(handoffContext());
          servingGeneration = await capabilities.observeTraffic(handoffContext());
        } catch (recoveryError) {
          servingGeneration = 'unknown';
          recoveryErrors.push(recoveryError);
        }
      }
      if (servingGeneration === 'previous') {
        try {
          await capabilities.assertServing(handoffContext(), 'previous');
          if (currentSwitched) {
            if (!activation.restoreCurrent) {
              throw new Error(
                'Release engine supplied no current-link restore capability',
              );
            }
            await activation.restoreCurrent();
            currentSwitched = false;
          }
        } catch (recoveryError) {
          servingGeneration = 'unknown';
          recoveryErrors.push(recoveryError);
        }
      }
      if (servingGeneration === 'previous' && finalStarted) {
        try {
          await capabilities.cleanupFinal(handoffContext());
        } catch (recoveryError) {
          recoveryErrors.push(recoveryError);
        }
      }
      if (servingGeneration === 'previous' && candidateStarted) {
        try {
          recoveryErrors.push(...(await retireCandidate()));
        } catch (recoveryError) {
          recoveryErrors.push(recoveryError);
        }
      }
      const reportedServingGeneration =
        servingGeneration === 'previous'
          ? 'previous'
          : servingGeneration === 'candidate' || servingGeneration === 'final'
            ? 'target'
            : 'unknown';
      throw new ProcessActivationFailure(
        recoveryErrors.length === 0
          ? 'PM2 target-binding handoff failed; previous generation restored'
          : 'PM2 target-binding handoff failed; recovery was incomplete',
        {
          actions: activation.actions,
          after:
            reportedServingGeneration === 'previous'
              ? Object.keys(restoredPreviousSnapshots).length > 0
                ? restoredPreviousSnapshots
                : activation.before
              : servingGeneration === 'final'
                ? finalSnapshots
                : servingGeneration === 'candidate'
                  ? candidateSnapshots
                  : {},
          observation: reportedServingGeneration === 'unknown' ? 'unknown' : 'complete',
          servingGeneration: reportedServingGeneration,
          interruptionMs: null,
          temporaryProcesses: temporary?.evidence(),
          timeline: { targetReadyAt, trafficSwitches, oldProcessStops },
        },
        { cause: new AggregateError([error, ...recoveryErrors]) },
      );
    }
  };
}
