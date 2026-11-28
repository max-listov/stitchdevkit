import type { ReleaseAvailabilityEvidence } from '../../../src/release-availability.ts';
import type { DatabaseMutationEvidence } from '../engine/database-evidence-schema.ts';
import type { ReleaseAttempt } from '../engine/outcome-schema.ts';
import { refusalCode } from '../engine/refusal-code.ts';
import type { ReleaseCommandResult } from '../release/result-schema.ts';
import type { ReleaseAttemptFinishedEvent } from './progress-contract.ts';
import { progressText, type ReleaseProgress } from './progress-stream.ts';

/**
 * What the terminal event is computed from, whichever record supplies it: the
 * operator's `ReleaseCommandResult`, or the node's attempt when `deploy result`
 * closes a stream whose operator ended first. One projection reads both.
 */
interface AttemptFacts {
  status: ReleaseCommandResult['status'];
  sha: string | null;
  launchedNode: boolean;
  recovery: ReleaseAttempt['recovery'] | null;
  activation: NonNullable<ReleaseAttempt['processActivation']>['progress'] | undefined;
  rollbackActivated: boolean;
  database: DatabaseMutationEvidence | null;
  failure: { stage: string | null; kind: string; detail: string } | null;
  availability: ReleaseAvailabilityEvidence;
  durationMs: number;
}

function factsOfResult(
  result: ReleaseCommandResult,
  phase: ReleaseAttemptFinishedEvent['phase'],
): AttemptFacts {
  return {
    status: result.status,
    sha: result.sha || null,
    launchedNode: phase === 'node' && result.launch?.state !== 'launcher-not-invoked',
    recovery: result.recovery ?? null,
    activation: result.processActivation?.progress,
    rollbackActivated:
      result.rollback?.verification.status === 'failed' ||
      result.rollback?.verification.status === 'verified',
    database: result.database,
    failure: result.failure
      ? {
          stage: result.failure.stage,
          kind: result.failure.kind,
          detail: result.failure.engineDetail ?? result.failure.detail,
        }
      : null,
    availability: result.serviceAvailability,
    durationMs: result.durationMs,
  };
}

function factsOfAttempt(attempt: ReleaseAttempt): AttemptFacts {
  const finishedAt = attempt.finishedAt ? Date.parse(attempt.finishedAt) : Number.NaN;
  return {
    status: attempt.status === 'verified' ? 'succeeded' : 'failed',
    sha: attempt.sha,
    launchedNode: true,
    recovery: attempt.recovery,
    activation: attempt.processActivation?.progress,
    rollbackActivated:
      attempt.rollback?.verification.status === 'failed' ||
      attempt.rollback?.verification.status === 'verified',
    database: attempt.database,
    failure:
      attempt.status === 'verified'
        ? null
        : {
            stage: attempt.stage,
            kind: attempt.failureKind ?? 'failed',
            detail: attempt.failureDetail ?? attempt.failureKind ?? 'failed',
          },
    availability: attempt.availability,
    durationMs: Number.isNaN(finishedAt)
      ? 0
      : Math.max(0, finishedAt - Date.parse(attempt.startedAt)),
  };
}

/** Whether anything production serves was changed: a process, the current link or the database. */
function productionChanged(facts: AttemptFacts): boolean | null {
  const activation = facts.activation;
  const processes =
    activation !== undefined &&
    (activation.candidateStart !== 'not-attempted' ||
      (activation.predecessorStop ?? 'not-attempted') !== 'not-attempted' ||
      activation.currentSwitch !== 'not-attempted');
  const database =
    facts.database !== null &&
    (facts.database.migrationsApplied || facts.database.seedExecuted);
  if (processes || database || facts.rollbackActivated) return true;
  return facts.recovery === 'not-needed' ? false : null;
}

function outcomeOf(
  facts: AttemptFacts,
): Pick<ReleaseAttemptFinishedEvent, 'outcome' | 'productionTouched' | 'nextAction'> {
  if (facts.status === 'succeeded')
    return { outcome: 'released', productionTouched: true, nextAction: 'none' };
  if (facts.status === 'no-op')
    return { outcome: 'no-op', productionTouched: false, nextAction: 'none' };
  if (!facts.launchedNode)
    return {
      outcome: 'refused-before-production',
      productionTouched: false,
      nextAction: 'fix-and-retry',
    };
  if (facts.recovery === 'rolled-back')
    return { outcome: 'restored', productionTouched: true, nextAction: 'fix-and-retry' };
  if (facts.recovery === 'manual-required')
    return {
      outcome: 'manual-required',
      productionTouched: productionChanged(facts),
      nextAction: 'follow-recovery-steps',
    };
  const touched = productionChanged(facts);
  if (touched === false)
    return {
      outcome: 'refused-before-mutation',
      productionTouched: false,
      nextAction: 'fix-and-retry',
    };
  return {
    outcome: 'unknown',
    productionTouched: touched,
    nextAction: 'read-terminal-result',
  };
}

function finish(
  progress: ReleaseProgress,
  facts: AttemptFacts,
  closedBy: ReleaseAttemptFinishedEvent['closedBy'],
): ReleaseAttemptFinishedEvent | null {
  if (progress.closed) return null;
  const phase = progress.currentPhase;
  const gate = progress.failedGate;
  const detail = facts.failure?.detail ?? null;
  const firstLine = detail === null ? null : (detail.split('\n')[0] ?? detail);
  const availability = facts.availability;
  const event = progress.record({
    kind: 'attempt.finished',
    ...outcomeOf(facts),
    sha: facts.sha,
    stoppedAt:
      facts.status === 'failed' || facts.status === 'rejected'
        ? { phase, stage: facts.failure?.stage ?? null, gate: gate?.gate ?? null }
        : null,
    release: progress.naming,
    failure:
      gate?.failure ??
      (firstLine === null
        ? null
        : {
            code: refusalCode(firstLine) ?? facts.failure?.kind ?? 'failed',
            message: progressText(firstLine),
          }),
    downtimeMs: availability.status === 'measured' ? availability.interruptionMs : null,
    durationMs: facts.durationMs,
    closedBy,
  });
  if (event.kind !== 'attempt.finished')
    throw new Error('release-progress-terminal-unwritten');
  return event;
}

/**
 * Close the attempt's stream with the result the release already computed.
 *
 * The outcome is read from the same `ReleaseCommandResult` the operator's
 * summary is printed from, so the event cannot say something the result does
 * not: this is a projection, not a second judgement of how the release went.
 */
export function finishReleaseProgress(
  progress: ReleaseProgress,
  result: ReleaseCommandResult,
): ReleaseAttemptFinishedEvent | null {
  return finish(progress, factsOfResult(result, progress.currentPhase), 'operator');
}

/** Close a stream its operator left open, from the attempt the node retained. */
export function finishReleaseProgressFromAttempt(
  progress: ReleaseProgress,
  attempt: ReleaseAttempt,
): void {
  progress.enter('node');
  finish(progress, factsOfAttempt(attempt), 'terminal-result');
}
