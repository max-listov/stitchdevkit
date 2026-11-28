import {
  DEFAULT_PUBLICATION_RERUN_WINDOW_MS,
  type PublicationCandidateCheckpoint,
  type PublicationCoordinationEvidence,
  type PublicationObserverPolicy,
} from './candidate-contract.ts';

/**
 * Whether anything can still contradict a failure that has been observed.
 *
 * A candidate whose CI failed used to be finished on the spot, and that froze one
 * journal in the worst possible position: the failure belonged to a run a newer one
 * had already replaced, the publication was `running`, the registry was `absent`,
 * and observation stopped exactly before the real evidence arrived. The publication
 * then succeeded — so the record claimed a CI failure this tree never had and knew
 * nothing of a publication that existed.
 *
 * A publication that has STARTED can still contradict the failure, so the candidate
 * is not finished while it runs. A publication merely queued does not hold the
 * candidate open: the workflows are gated on the CI, so a queued one will not start
 * on its own after a real failure — and a failed candidate that kept asking forever
 * is the defect this predicate was written for. What made the frozen journal
 * possible was the failure being wrong, not the state machine: the run it named had
 * already been replaced by a newer one, and that is fixed where runs are chosen.
 */
function stillMoving(coordination: PublicationCandidateCheckpoint['coordination']) {
  return coordination.publication.state === 'running';
}

export function coordinationIsTerminal(
  coordination: PublicationCoordinationEvidence,
): boolean {
  if (stillMoving(coordination)) return false;
  return (
    coordination.ci.state === 'failed' ||
    coordination.ci.state === 'cancelled' ||
    coordination.ci.state === 'skipped' ||
    coordination.publication.state === 'failed' ||
    coordination.publication.state === 'cancelled' ||
    coordination.publication.state === 'skipped' ||
    coordination.registry.state === 'failed' ||
    coordination.registry.state === 'cancelled' ||
    (coordination.ci.state === 'succeeded' &&
      coordination.publication.state === 'succeeded' &&
      coordination.registry.state === 'published')
  );
}

export function terminal(checkpoint: PublicationCandidateCheckpoint): boolean {
  return (
    checkpoint.coordination.supersededBy !== undefined ||
    checkpoint.coordination.retired !== undefined ||
    coordinationIsTerminal(checkpoint.coordination)
  );
}

export function settleCoordination(
  coordination: PublicationCoordinationEvidence,
  settledAt: string,
): PublicationCoordinationEvidence {
  return {
    ...coordination,
    health: {
      ...coordination.health,
      status: 'settled',
      observedAt: settledAt,
      nextPollAt: null,
      detail: 'candidate reached its final state; the provider is no longer observed',
    },
  };
}

export function transitionFor(coordination: PublicationCoordinationEvidence): {
  stage: 'intent' | 'ci' | 'publish';
  state: 'running' | 'verified' | 'failed';
  ordinal: number;
} {
  if (
    coordination.ci.state === 'failed' ||
    coordination.ci.state === 'cancelled' ||
    coordination.ci.state === 'skipped'
  ) {
    return { stage: 'ci', state: 'failed', ordinal: 2 };
  }
  if (coordination.ci.state !== 'succeeded') {
    return { stage: 'ci', state: 'running', ordinal: 2 };
  }
  if (
    coordination.publication.state === 'failed' ||
    coordination.publication.state === 'cancelled' ||
    coordination.publication.state === 'skipped' ||
    coordination.registry.state === 'failed' ||
    coordination.registry.state === 'cancelled'
  ) {
    return { stage: 'publish', state: 'failed', ordinal: 3 };
  }
  if (
    coordination.publication.state === 'succeeded' &&
    coordination.registry.state === 'published'
  ) {
    return { stage: 'publish', state: 'verified', ordinal: 3 };
  }
  return { stage: 'publish', state: 'running', ordinal: 3 };
}

/**
 * Until when a failed answer can still be taken back by a rerun of the same run.
 *
 * A failed provider run is not the end of it: GitHub reruns it as a new attempt of
 * the same run id, and that attempt is the answer the owner meant. Settling the
 * moment the failure was seen made the rerun invisible. Measured on stitchkit
 * 0.100.1: the publish job failed on a registry that took ten minutes to show the
 * version, the observer settled twelve seconds later, and the successful attempt 2
 * five minutes after that never reached the journal — which kept saying `failed`
 * about a package that was published. The same release line had been recorded
 * correctly once, only because that rerun came before the failure was seen.
 *
 * So a failure that belongs to a run is final only after the policy's window has
 * passed since it happened. A skipped run is not here: nothing failed, a condition
 * said not to run it, and a rerun would say the same.
 */
function rerunOpenUntil(
  policy: PublicationObserverPolicy,
  coordination: PublicationCoordinationEvidence,
): string | null {
  const windowMs = policy.rerunWindowMs ?? DEFAULT_PUBLICATION_RERUN_WINDOW_MS;
  if (windowMs === 0 || transitionFor(coordination).state !== 'failed') return null;
  let until: number | null = null;
  for (const evidence of [coordination.ci, coordination.publication]) {
    if (evidence.state !== 'failed' && evidence.state !== 'cancelled') continue;
    if (evidence.runId === null) continue;
    const failedAt = new Date(
      evidence.eventAt ?? coordination.health.observedAt,
    ).getTime();
    until = Math.max(until ?? 0, failedAt + windowMs);
  }
  return until === null ? null : new Date(until).toISOString();
}

export function awaitingRerun(
  policy: PublicationObserverPolicy,
  coordination: PublicationCoordinationEvidence,
  now: string,
): string | null {
  const until = rerunOpenUntil(policy, coordination);
  return until !== null && now < until ? until : null;
}
