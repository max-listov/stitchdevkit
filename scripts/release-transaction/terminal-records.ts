import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { publicationFailureDetail, recordNodePublication } from 'stitchdevkit/release';
import { durableFiles } from '../../packages/sdk/src/durable-file.ts';
import type { TransactionContext } from './context.ts';
import {
  RELEASE_TRANSACTION_STAGES,
  type ReleaseOwnerProfile,
  type ReleaseTransactionOutcome,
  type ReleaseTransactionState,
  ReleaseTransactionStateSchema,
} from './contract.ts';
import { redactReleaseLog } from './io.ts';
import { createCanonicalReleaseObservationStore } from './observation.ts';
import { projectCanonicalReleaseTransition } from './publication-projection.ts';
import { readRecordedState, unreadableStateNote } from './recorded-state.ts';

/** The outcomes that end a transaction without a verified release. */
export type TerminalOutcome = 'identity-incomplete' | 'failed' | 'fenced';

/**
 * The handler of a record that may fail without failing the transaction. The failure is not
 * silent: a record that was not written must be distinguishable from a record there was
 * nothing to write, so the cause goes to the controller's own log.
 */
function failOpen(what: string): (cause: unknown) => void {
  return (cause) => console.error(`release-transaction-record-failed: ${what}`, cause);
}

/**
 * Mirror a finished publication into the node's own read surface.
 *
 * The transaction already keeps a durable, digest-chained record of itself —
 * under a state root only root can read, with no command that reads it. So the
 * one release nobody outside could see was the one that produces everything
 * else. This writes the same verdict where the node's other read surfaces live,
 * and is strictly fail-open: the publication is decided, signed and recorded
 * before this runs, and a registry that could fail it would be a reader turned
 * into an authority.
 */
export async function recordPublication(
  tx: TransactionContext,
  state: ReleaseTransactionState,
  detail?: string,
): Promise<void> {
  const { profile } = tx;
  await recordNodePublication({
    stateRoot: tx.environment.nodeStateRoot,
    publication: {
      version: profile.version,
      candidateSha: profile.candidateSha,
      channel: profile.channel,
      boundary: state.state,
      verified: state.state === 'release-verified',
      tagObject: state.tagObject,
      suiteDigest: state.suiteDigest,
      channelRevision: state.channelRevision,
      sealedAt: profile.sealedAt,
      recordedAt: new Date().toISOString(),
      ...(detail ? { detail: redactReleaseLog(detail).slice(0, 2_000) } : {}),
    },
  }).catch(failOpen('node publication'));
}

/**
 * The record of how a transaction ended without a verdict: the controller outcome that
 * the observation lane can rebuild its terminal event from, the terminal event itself,
 * its publication projection and the node's registry entry. Each is read by a different
 * surface and each may fail without failing the transaction.
 */
export async function observeTerminal(
  tx: TransactionContext,
  state: ReleaseTransactionState,
  outcome: TerminalOutcome,
  /** The redacted cause of a failed attempt, for the readers outside this host. */
  cause?: string,
): Promise<void> {
  const occurredAt = new Date().toISOString();
  const outcomeRecord = {
    schema: 'canonical-release-controller-outcome/v1',
    outcome,
    occurredAt,
    state,
  };
  await durableFiles
    .replace(
      `${JSON.stringify(outcomeRecord, null, 2)}\n`,
      path.join(
        tx.root,
        'controller-outcomes',
        `${canonicalDigest({ outcome, transitionDigest: state.transitionDigest })}.json`,
      ),
    )
    .catch(failOpen('controller outcome'));
  await createCanonicalReleaseObservationStore({
    stateRoot: tx.profile.stateRoot,
    expectedUid: tx.environment.ownerUid,
    mirrorEnabled: tx.profile.mirror.enabled,
  })
    .appendState(state, outcome, 'terminal', occurredAt)
    .catch(failOpen('observation journal'));
  await projectCanonicalReleaseTransition({
    publicationRoot: tx.environment.publicationRoot,
    state,
    repositoryRoot: tx.profile.repositoryRoot,
    terminalOutcome: outcome,
    occurredAt,
    ...(cause === undefined ? {} : { detail: publicationFailureDetail(cause) }),
  }).catch(failOpen('publication projection'));
  await recordPublication(tx, state, cause ?? `publication ${outcome}`);
}

/**
 * The state of an outcome reached before any transition was recorded, derived from the
 * sealed profile alone: the same profile and outcome always name the same invocation, so a
 * repeated refusal appends one record rather than a new one each time.
 */
export function deterministicOutcomeState(
  profile: ReleaseOwnerProfile,
  outcome: TerminalOutcome,
): ReleaseTransactionState {
  const identityDigest = canonicalDigest({ profile, outcome });
  const invocationId = `${identityDigest.slice(0, 8)}-${identityDigest.slice(8, 12)}-4${identityDigest.slice(13, 16)}-8${identityDigest.slice(17, 20)}-${identityDigest.slice(20, 32)}`;
  const transitionDigest = canonicalDigest({
    invocationId,
    outcome,
    candidateSha: profile.candidateSha,
  });
  return ReleaseTransactionStateSchema.parse({
    schemaVersion: 1,
    invocationId,
    version: profile.version,
    candidateSha: profile.candidateSha,
    intentDigest: canonicalDigest(profile),
    state: 'candidate-sealed',
    plannedStages: RELEASE_TRANSACTION_STAGES,
    sealedAt: profile.sealedAt,
    updatedAt: profile.sealedAt,
    tagObject: null,
    suiteDigest: null,
    releaseDigest: null,
    receiptDigest: null,
    channelStatementDigest: null,
    channelRevision: null,
    verificationAt: null,
    transitionRevision: 1,
    transitionDigest,
    previousTransitionDigest: null,
  });
}

/**
 * The durable cause of a failed attempt, kept in the transaction's own `failures/`.
 * It is the only place the message of a failure is written down: the observation
 * records carry the stage and the outcome, not the reason.
 */
export async function writeFailureRecord(
  tx: TransactionContext,
  failure: Extract<ReleaseTransactionOutcome, { status: 'failed' }>,
): Promise<void> {
  await durableFiles.replace(
    `${JSON.stringify({ schemaVersion: 1, ...failure, failedAt: new Date().toISOString() }, null, 2)}\n`,
    path.join(tx.root, 'failures', `${Date.now()}-${randomUUID()}.json`),
  );
}

/**
 * The failed outcome of an attempt that threw inside the fence: the stage its own
 * state file says it stopped at (or the earliest, with the reason that could not be
 * measured), the redacted cause, and where the evidence is still sitting — named
 * because it will not be for long: the next transaction reclaims finished attempts,
 * and a gate that fails here and passes when rerun by hand cannot be diagnosed from
 * anything else.
 */
export async function recordTransactionFailure(
  tx: TransactionContext,
  error: unknown,
): Promise<Extract<ReleaseTransactionOutcome, { status: 'failed' }>> {
  const recorded = await readRecordedState(
    path.join(tx.root, 'state.json'),
    tx.environment.ownerUid,
  );
  const failure: Extract<ReleaseTransactionOutcome, { status: 'failed' }> = {
    status: 'failed',
    boundary: recorded.status === 'ok' ? recorded.value.state : 'candidate-sealed',
    message: redactReleaseLog(
      (error instanceof Error ? error.message : String(error)) +
        (recorded.status === 'unavailable' ? unreadableStateNote(recorded.cause) : ''),
    ),
    evidenceRoot: tx.root,
  };
  await writeFailureRecord(tx, failure).catch(failOpen('failure record'));
  await observeTerminal(
    tx,
    recorded.status === 'ok'
      ? recorded.value
      : deterministicOutcomeState(tx.profile, 'failed'),
    'failed',
    failure.message,
  );
  return failure;
}

/** The outcome of a controller that found the fence held by another: recorded, never run. */
export async function recordFencedController(
  tx: TransactionContext,
): Promise<ReleaseTransactionOutcome> {
  const current = await readRecordedState(
    path.join(tx.root, 'state.json'),
    tx.environment.ownerUid,
  );
  if (current.status === 'unavailable')
    console.error('release-transaction-state-unreadable:', current.cause);
  await observeTerminal(
    tx,
    current.status === 'ok'
      ? current.value
      : deterministicOutcomeState(tx.profile, 'fenced'),
    'fenced',
  );
  return { status: 'fenced', version: tx.profile.version, channel: tx.profile.channel };
}
