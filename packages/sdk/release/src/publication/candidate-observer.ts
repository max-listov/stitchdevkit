import packageMetadata from '../../../package.json' with { type: 'json' };
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { assertReleaseContentNotes } from '../release/content-contract.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import { mergePublicationAuthorityEvidence } from './authority-evidence.ts';
import {
  type PublicationAuthoritySnapshot,
  PublicationAuthoritySnapshotSchema,
  type PublicationCandidateCheckpoint,
  type PublicationCandidateDeclaration,
  PublicationCandidateDeclarationSchema,
  type PublicationCandidateOutcome,
  PublicationCandidateOutcomeSchema,
  type PublicationCandidateSupersession,
  type PublicationCoordinationEvidence,
  StrictPublicationCandidateCheckpointSchema,
} from './candidate-contract.ts';
import {
  publicationCandidateTransitionLockPath,
  readPublicationCandidateCheckpoint,
  writePublicationCandidateCheckpoint,
} from './candidate-storage.ts';
import {
  awaitingRerun,
  coordinationIsTerminal,
  settleCoordination,
  terminal,
  transitionFor,
} from './candidate-verdict.ts';
import { appendPublicationEvent } from './observation.ts';
import { enrichCoordinationMetadata } from './sibling-metadata.ts';

export interface PublicationAuthorityObserver {
  observe(
    declaration: PublicationCandidateDeclaration,
  ): Promise<PublicationAuthoritySnapshot>;
}

export function publicationCandidateIntentDigest(
  declaration: PublicationCandidateDeclaration,
): string {
  return canonicalDigest({
    observerId: declaration.observerId,
    identity: declaration.identity,
    invocationId: declaration.invocationId,
    sha: declaration.sha,
    version: declaration.version,
    tag: declaration.tag,
    policy: declaration.policy,
    ...(declaration.releaseContent ? { releaseContent: declaration.releaseContent } : {}),
    ...(declaration.releaseIntent ? { releaseIntent: declaration.releaseIntent } : {}),
    ...(declaration.actor ? { actor: declaration.actor } : {}),
    ...(declaration.attemptNumber !== undefined
      ? { attemptNumber: declaration.attemptNumber }
      : {}),
  });
}

function after(iso: string, durationMs: number): string {
  return new Date(new Date(iso).getTime() + durationMs).toISOString();
}

function initialCoordination(
  declaration: PublicationCandidateDeclaration,
  digest: string,
): PublicationCoordinationEvidence {
  const unknown = {
    state: 'unknown',
    runId: null,
    attempt: null,
    url: null,
    eventAt: null,
    jobs: [],
    supersededRuns: [],
    siblingRuns: [],
    laterRuns: [],
    priorAttempts: [],
  } satisfies PublicationCoordinationEvidence['ci'];
  return {
    schema: 'publication-coordination/v1',
    writtenByVersion: packageMetadata.version,
    intentDigest: digest,
    policyId: declaration.policy.id,
    ci: unknown,
    publication: unknown,
    registry: {
      state: 'absent',
      releaseId: null,
      url: null,
      eventAt: null,
      digest: null,
    },
    health: {
      status: 'fresh',
      observedAt: declaration.declaredAt,
      lastSuccessfulAt: null,
      staleAfterMs: declaration.policy.staleAfterMs,
      nextPollAt: declaration.declaredAt,
      consecutiveFailures: 0,
      detail: null,
    },
  };
}

function transitionKey(coordination: PublicationCoordinationEvidence): string {
  return canonicalDigest({
    intentDigest: coordination.intentDigest,
    ci: coordination.ci,
    publication: coordination.publication,
    registry: coordination.registry,
    health: coordination.health.status,
  });
}

export async function appendPublicationCoordination(input: {
  root: string;
  declaration: PublicationCandidateDeclaration;
  coordination: PublicationCoordinationEvidence;
  transitionKey: string;
  transition?: {
    stage: 'intent' | 'ci' | 'publish';
    state: 'running' | 'verified' | 'failed' | 'superseded';
    ordinal: number;
  };
}): Promise<void> {
  const transition = input.transition ?? transitionFor(input.coordination);
  const metadata = await enrichCoordinationMetadata({
    root: input.root,
    declaration: input.declaration,
    initial: transition.stage === 'intent',
    transitionKey: input.transitionKey,
  });
  await appendPublicationEvent({
    root: input.root,
    run: {
      identity: input.declaration.identity,
      invocationId: input.declaration.invocationId,
      sha: input.declaration.sha,
      version: input.declaration.version,
      tag: input.declaration.tag,
      plannedStages: ['intent', 'ci', 'publish'],
      ...(metadata.releaseContent ? { releaseContent: metadata.releaseContent } : {}),
      ...(metadata.releaseIntent ? { releaseIntent: metadata.releaseIntent } : {}),
      ...(metadata.actor ? { actor: metadata.actor } : {}),
      ...(metadata.attemptNumber !== undefined
        ? { attemptNumber: metadata.attemptNumber }
        : {}),
      evidence: {
        ci: input.coordination.ci.url,
        release: input.coordination.registry.url ?? input.coordination.publication.url,
        coordination: input.coordination,
      },
    },
    transition: {
      stage: transition.stage,
      state: transition.state,
      transitionOrdinal: transition.ordinal,
      occurredAt: input.coordination.health.observedAt,
      transitionKey: metadata.transitionKey,
    },
  });
}

export async function declarePublicationCandidateLocked(input: {
  root: string;
  declaration: PublicationCandidateDeclaration;
  supersedes?: PublicationCandidateSupersession;
}): Promise<PublicationCandidateOutcome> {
  const declaration = PublicationCandidateDeclarationSchema.parse(input.declaration);
  if (declaration.releaseContent) assertReleaseContentNotes(declaration.releaseContent);
  const digest = publicationCandidateIntentDigest(declaration);
  const existing = await readPublicationCandidateCheckpoint({
    root: input.root,
    observerId: declaration.observerId,
  });
  if (existing?.intentDigest === digest) {
    return PublicationCandidateOutcomeSchema.parse({
      schema: 'publication-candidate-outcome/v1',
      status: 'declared',
      checkpoint: existing,
    });
  }
  if (
    existing?.coordination.supersededBy &&
    (!input.supersedes ||
      canonicalDigest(input.supersedes) !==
        canonicalDigest(existing.coordination.supersededBy))
  )
    throw new Error('publication-supersede-pending-use-supersede-to-resume');
  if (existing && !terminal(existing)) {
    throw new Error(
      `Publication observer ${declaration.observerId} already has a non-terminal candidate`,
    );
  }
  const coordination = initialCoordination(declaration, digest);
  const key = transitionKey(coordination);
  const checkpoint = StrictPublicationCandidateCheckpointSchema.parse({
    schema: 'publication-candidate-checkpoint/v1',
    declaration,
    ...(input.supersedes ? { supersedes: input.supersedes } : {}),
    intentDigest: digest,
    coordination,
    lastTransitionKey: key,
    updatedAt: declaration.declaredAt,
  });
  await appendPublicationCoordination({
    root: input.root,
    declaration,
    coordination,
    transitionKey: key,
    transition: { stage: 'intent', state: 'running', ordinal: 1 },
  });
  const written = await writePublicationCandidateCheckpoint(input.root, checkpoint);
  return PublicationCandidateOutcomeSchema.parse({
    schema: 'publication-candidate-outcome/v1',
    status: 'declared',
    checkpoint: written,
  });
}

export async function declarePublicationCandidate(input: {
  root: string;
  declaration: PublicationCandidateDeclaration;
}): Promise<PublicationCandidateOutcome> {
  const declaration = PublicationCandidateDeclarationSchema.parse(input.declaration);
  return withKernelFileLock(
    publicationCandidateTransitionLockPath(input.root, declaration.observerId),
    () => declarePublicationCandidateLocked({ ...input, declaration }),
  );
}

function failedCoordination(input: {
  checkpoint: PublicationCandidateCheckpoint;
  now: string;
  error: unknown;
}): PublicationCoordinationEvidence {
  const previous = input.checkpoint.coordination;
  const failures = Math.min(previous.health.consecutiveFailures + 1, 32);
  const age = previous.health.lastSuccessfulAt
    ? new Date(input.now).getTime() - new Date(previous.health.lastSuccessfulAt).getTime()
    : null;
  const delay = Math.min(
    input.checkpoint.declaration.policy.pollIntervalMs * 2 ** Math.min(failures - 1, 10),
    input.checkpoint.declaration.policy.maxBackoffMs,
  );
  return {
    ...previous,
    health: {
      status:
        age !== null && age > input.checkpoint.declaration.policy.staleAfterMs
          ? 'stale'
          : 'unavailable',
      observedAt: input.now,
      lastSuccessfulAt: previous.health.lastSuccessfulAt,
      staleAfterMs: input.checkpoint.declaration.policy.staleAfterMs,
      nextPollAt: after(input.now, delay),
      consecutiveFailures: failures,
      detail:
        input.error instanceof Error
          ? input.error.message.slice(0, 512)
          : 'provider error',
    },
  };
}

function observedCoordination(input: {
  checkpoint: PublicationCandidateCheckpoint;
  snapshot: PublicationAuthoritySnapshot;
  now: string;
}): PublicationCoordinationEvidence {
  const stale =
    new Date(input.now).getTime() - new Date(input.snapshot.observedAt).getTime() >
    input.checkpoint.declaration.policy.staleAfterMs;
  const previous = input.checkpoint.coordination;
  return {
    schema: 'publication-coordination/v1',
    /*
     * Stamped where the evidence is PRODUCED, not where it is stored, because the
     * same evidence reaches two reading surfaces and only the stored one carried a
     * stamp of its own. Whoever reads it — checkpoint or journal — now holds the
     * version that measured it.
     */
    writtenByVersion: packageMetadata.version,
    intentDigest: input.checkpoint.intentDigest,
    policyId: input.checkpoint.declaration.policy.id,
    ci: mergePublicationAuthorityEvidence(previous.ci, input.snapshot.ci),
    publication: mergePublicationAuthorityEvidence(
      previous.publication,
      input.snapshot.publication,
    ),
    registry: input.snapshot.registry,
    health: {
      status: stale ? 'stale' : 'fresh',
      observedAt: input.now,
      lastSuccessfulAt: input.snapshot.observedAt,
      staleAfterMs: input.checkpoint.declaration.policy.staleAfterMs,
      nextPollAt: after(input.now, input.checkpoint.declaration.policy.pollIntervalMs),
      consecutiveFailures: 0,
      detail: stale
        ? 'provider snapshot is older than the declared freshness budget'
        : null,
    },
  };
}

async function reconcilePublicationCandidateLocked(input: {
  root: string;
  observerId: string;
  observer: PublicationAuthorityObserver;
  now?: Date;
  ignoreSchedule?: boolean;
  refreshSettled?: boolean;
}): Promise<PublicationCandidateOutcome> {
  const checkpoint = await readPublicationCandidateCheckpoint({
    root: input.root,
    observerId: input.observerId,
  });
  if (!checkpoint) {
    return PublicationCandidateOutcomeSchema.parse({
      schema: 'publication-candidate-outcome/v1',
      status: 'idle',
      observerId: input.observerId,
    });
  }
  /*
   * A finished candidate is not observed again, and this is where that was
   * missing. `terminal` existed and only `declare` asked it, so the timer kept
   * reconciling a published release forever: measured on this node, the
   * stitchkit-stable observer re-asked GitHub every ten seconds from 2026-08-29
   * to 2026-09-15 for a candidate whose registry state had been `published` the
   * whole time — `appended: false` on every single run, the same
   * `lastTransitionKey` throughout. The cost was not only the calls: four
   * consecutive `gh` timeouts turned the observer's health `stale`, so the one
   * signal that says "this observer is not working" was produced by work that
   * should never have happened.
   *
   * `ignoreSchedule` does not reach past this. That flag exists to poll now
   * rather than at the scheduled minute. Only the explicit one-shot
   * `refreshSettled` operation can ask again after a provider rerun.
   */
  const now = (input.now ?? new Date()).toISOString();
  /*
   * A record that already settled stays settled: the window decides when a failure
   * may settle, and only the explicit refresh reopens a settled answer.
   */
  const rerunPending =
    checkpoint.coordination.supersededBy === undefined &&
    checkpoint.coordination.health.status !== 'settled' &&
    awaitingRerun(checkpoint.declaration.policy, checkpoint.coordination, now) !== null;
  const wasTerminal = terminal(checkpoint) && !rerunPending;
  if (wasTerminal && (!input.refreshSettled || checkpoint.coordination.supersededBy)) {
    // Closing health is recorded once in both surfaces; subsequent timer reads
    // neither contact the provider nor append another terminal observation.
    if (checkpoint.coordination.health.status === 'settled') {
      return PublicationCandidateOutcomeSchema.parse({
        schema: 'publication-candidate-outcome/v1',
        status: 'settled',
        checkpoint,
      });
    }
    const coordination = settleCoordination(checkpoint.coordination, now);
    const key = transitionKey(coordination);
    if (checkpoint.lastTransitionKey !== key)
      await appendPublicationCoordination({
        root: input.root,
        declaration: checkpoint.declaration,
        coordination,
        transitionKey: key,
      });
    const closed = StrictPublicationCandidateCheckpointSchema.parse({
      ...checkpoint,
      coordination,
      lastTransitionKey: key,
      updatedAt: now,
    });
    const written = await writePublicationCandidateCheckpoint(input.root, closed);
    return PublicationCandidateOutcomeSchema.parse({
      schema: 'publication-candidate-outcome/v1',
      status: 'settled',
      checkpoint: written,
    });
  }
  const due = checkpoint.coordination.health.nextPollAt;
  if (!input.ignoreSchedule && !input.refreshSettled && due !== null && now < due) {
    return PublicationCandidateOutcomeSchema.parse({
      schema: 'publication-candidate-outcome/v1',
      status: 'deferred',
      checkpoint,
    });
  }

  let coordination: PublicationCoordinationEvidence;
  let providerAnswered = false;
  try {
    const snapshot = PublicationAuthoritySnapshotSchema.parse(
      await input.observer.observe(checkpoint.declaration),
    );
    coordination = observedCoordination({
      checkpoint,
      snapshot,
      now: (input.now ?? new Date()).toISOString(),
    });
    providerAnswered = true;
  } catch (error) {
    coordination = failedCoordination({
      checkpoint,
      now: (input.now ?? new Date()).toISOString(),
      error,
    });
  }
  const observedAt = coordination.health.observedAt;
  const rerunUntil = providerAnswered
    ? awaitingRerun(checkpoint.declaration.policy, coordination, observedAt)
    : null;
  if (rerunUntil !== null) {
    /*
     * Waiting for a rerun is not watching a job run, so it is asked at half the
     * freshness budget rather than every poll interval: the record stays fresh and
     * a thirty-minute window costs sixty provider reads, not a hundred and eighty.
     */
    const policy = checkpoint.declaration.policy;
    coordination = {
      ...coordination,
      health: {
        ...coordination.health,
        nextPollAt: after(
          observedAt,
          Math.max(policy.pollIntervalMs, Math.floor(policy.staleAfterMs / 2)),
        ),
        detail:
          coordination.health.detail ??
          `the failed run can still be rerun; the failure is final at ${rerunUntil}`,
      },
    };
  }
  const checkpointCoordination =
    wasTerminal &&
    input.refreshSettled &&
    providerAnswered &&
    rerunUntil === null &&
    coordinationIsTerminal(coordination)
      ? settleCoordination(coordination, observedAt)
      : coordination;
  const key = transitionKey(checkpointCoordination);
  const appended = checkpoint.lastTransitionKey !== key;
  if (appended) {
    await appendPublicationCoordination({
      root: input.root,
      declaration: checkpoint.declaration,
      coordination: checkpointCoordination,
      transitionKey: key,
    });
  }
  const next = StrictPublicationCandidateCheckpointSchema.parse({
    ...checkpoint,
    coordination: checkpointCoordination,
    lastTransitionKey: key,
    updatedAt: observedAt,
  });
  const written = await writePublicationCandidateCheckpoint(input.root, next);
  return PublicationCandidateOutcomeSchema.parse({
    schema: 'publication-candidate-outcome/v1',
    status: 'observed',
    checkpoint: written,
    appended,
  });
}

export async function reconcilePublicationCandidate(input: {
  root: string;
  observerId: string;
  observer: PublicationAuthorityObserver;
  now?: Date;
  ignoreSchedule?: boolean;
  refreshSettled?: boolean;
}): Promise<PublicationCandidateOutcome> {
  return withKernelFileLock(
    publicationCandidateTransitionLockPath(input.root, input.observerId),
    () => reconcilePublicationCandidateLocked(input),
  );
}
