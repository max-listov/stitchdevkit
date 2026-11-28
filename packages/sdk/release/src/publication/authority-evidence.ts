import type {
  PublicationAuthoritySnapshot,
  PublicationCoordinationEvidence,
} from './candidate-contract.ts';

type HeldRun = PublicationCoordinationEvidence['ci']['laterRuns'][number];

function primaryRun(evidence: PublicationAuthoritySnapshot['ci']): HeldRun | null {
  if (evidence.runId === null || evidence.attempt === null) return null;
  return {
    runId: evidence.runId,
    attempt: evidence.attempt,
    state: evidence.state,
    url: evidence.url,
    eventAt: evidence.eventAt,
    ...(evidence.jobs.length ? { jobs: evidence.jobs } : {}),
  };
}

function newerRun(previous: HeldRun | undefined, incoming: HeldRun): HeldRun {
  if (!previous) return incoming;
  if (incoming.attempt !== previous.attempt)
    return incoming.attempt > previous.attempt ? incoming : previous;
  if (
    previous.eventAt !== null &&
    incoming.eventAt !== null &&
    incoming.eventAt < previous.eventAt
  )
    return previous;
  const moving = ['unknown', 'queued', 'running'];
  if (!moving.includes(previous.state) && moving.includes(incoming.state))
    return previous;
  return {
    ...incoming,
    ...(incoming.jobs === undefined && previous.jobs ? { jobs: previous.jobs } : {}),
  };
}

/** A provider snapshot classifies each run once; held history never shadows a fresh sibling. */
export function mergePublicationAuthorityEvidence(
  previous: PublicationCoordinationEvidence['ci'],
  incoming: PublicationAuthoritySnapshot['ci'],
): PublicationCoordinationEvidence['ci'] {
  const known = new Map<string, HeldRun>();
  const primary = primaryRun(previous);
  for (const run of [
    ...(primary ? [primary] : []),
    ...previous.laterRuns,
    ...previous.supersededRuns,
    ...previous.siblingRuns,
  ])
    known.set(run.runId, newerRun(known.get(run.runId), run));
  const incomingPrimary = primaryRun(incoming);
  const previousRun = incoming.runId === null ? undefined : known.get(incoming.runId);
  if (previousRun && incoming.attempt !== null && incoming.attempt < previousRun.attempt)
    return previous;

  let attempts = previous.priorAttempts;
  const seen = new Set<string>();
  const observe = (run: HeldRun): HeldRun => {
    if (seen.has(run.runId))
      throw new Error('publication-authority-run-identity-conflict');
    seen.add(run.runId);
    const prior = known.get(run.runId);
    if (prior && run.attempt > prior.attempt) {
      attempts = [
        ...attempts.filter(
          (entry) => entry.runId !== prior.runId || entry.attempt !== prior.attempt,
        ),
        { ...prior, jobs: prior.jobs ?? [] },
      ].slice(-8);
    }
    return newerRun(prior, run);
  };
  const observedPrimary = incomingPrimary ? observe(incomingPrimary) : null;
  const siblings = incoming.siblingRuns.map(observe);
  const superseded = incoming.supersededRuns.map(observe);
  const preserveSuccess =
    previous.state === 'succeeded' &&
    previous.runId !== null &&
    incoming.runId !== null &&
    incoming.runId !== previous.runId;
  const answer = preserveSuccess
    ? previous
    : {
        ...incoming,
        ...(observedPrimary
          ? { ...observedPrimary, jobs: observedPrimary.jobs ?? [] }
          : {}),
      };
  const siblingRuns = [
    ...siblings,
    ...previous.siblingRuns.filter((run) => !seen.has(run.runId)),
  ]
    .filter((run) => run.runId !== answer.runId)
    .slice(0, 8);
  const supersededRuns = [
    ...superseded,
    ...previous.supersededRuns.filter((run) => !seen.has(run.runId)),
  ]
    .filter((run) => run.runId !== answer.runId)
    .slice(0, 8);
  const classified = new Set([
    answer.runId,
    ...siblingRuns.map((run) => run.runId),
    ...supersededRuns.map((run) => run.runId),
  ]);
  const later = preserveSuccess ? observedPrimary : null;
  const laterRuns = previous.laterRuns
    .filter((run) => !classified.has(run.runId))
    .map((run) =>
      later?.runId === run.runId ? later : newerRun(known.get(run.runId), run),
    );
  if (later && !laterRuns.some((run) => run.runId === later.runId)) laterRuns.push(later);
  return {
    ...answer,
    siblingRuns,
    supersededRuns,
    laterRuns: laterRuns.slice(-8),
    priorAttempts: attempts,
  };
}
