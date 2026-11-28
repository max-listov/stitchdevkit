import path from 'node:path';
import {
  type CanonicalReleaseTransactionEvent,
  CanonicalReleaseTransactionEventSchema,
  canonicalDigest,
  type ReleaseReceipt,
  ReleaseReceiptSchema,
} from 'stitchdevkit';
import { MirrorStateSchema } from '../release-mirror-contract.ts';
import type { ReleaseTransactionState } from './contract.ts';
import { readOwned, transactionRoot } from './observation-files.ts';

export async function mirrorProjection(input: {
  stateRoot: string;
  version: string;
  expectedUid: number;
  mirrorEnabled: boolean;
  fallbackObservedAt: string;
}): Promise<CanonicalReleaseTransactionEvent['mirror']> {
  if (!input.mirrorEnabled) {
    return {
      status: 'disabled',
      observedAt: input.fallbackObservedAt,
      attemptCount: 0,
      projectionDigest: canonicalDigest({ status: 'disabled' }),
    };
  }
  const raw = await readOwned(
    path.join(transactionRoot(input.stateRoot, input.version), 'mirror.json'),
    input.expectedUid,
  ).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    return 'mirror-failed';
  });
  if (raw === 'mirror-failed') {
    return {
      status: 'mirror-failed',
      observedAt: input.fallbackObservedAt,
      attemptCount: 0,
      projectionDigest: canonicalDigest({
        status: 'mirror-failed',
        reason: 'unreadable',
      }),
    };
  }
  if (!raw) {
    return {
      status: 'mirror-pending',
      observedAt: input.fallbackObservedAt,
      attemptCount: 0,
      projectionDigest: canonicalDigest({ status: 'mirror-pending', attemptCount: 0 }),
    };
  }
  let mirror: ReturnType<typeof MirrorStateSchema.safeParse> | undefined;
  try {
    mirror = MirrorStateSchema.safeParse(JSON.parse(raw));
  } catch {
    mirror = undefined;
  }
  if (!mirror?.success) {
    return {
      status: 'mirror-failed',
      observedAt: input.fallbackObservedAt,
      attemptCount: 0,
      projectionDigest: canonicalDigest({ status: 'mirror-failed', reason: 'corrupt' }),
    };
  }
  const latest = mirror.data.attempts.at(-1);
  const status = mirror.data.status === 'mirrored' ? 'mirrored' : 'mirror-failed';
  return {
    status,
    observedAt: latest?.finishedAt ?? input.fallbackObservedAt,
    attemptCount: mirror.data.attempts.length,
    projectionDigest: canonicalDigest(mirror.data),
  };
}

function receiptLogReferences(receipt: ReleaseReceipt | null) {
  return receipt?.schemaVersion === 2
    ? receipt.gateEvidence.map((entry) => ({
        command: entry.command,
        digest: entry.logDigest,
        bytes: entry.bytes,
      }))
    : [];
}

export async function readReceiptForState(input: {
  stateRoot: string;
  state: ReleaseTransactionState;
  expectedUid: number;
}): Promise<ReleaseReceipt | null> {
  if (input.state.state !== 'release-verified' || !input.state.receiptDigest) return null;
  const raw = await readOwned(
    path.join(transactionRoot(input.stateRoot, input.state.version), 'receipt.json'),
    input.expectedUid,
    1_048_576,
  );
  const receipt = ReleaseReceiptSchema.parse(JSON.parse(raw));
  return receipt.receiptDigest === input.state.receiptDigest ? receipt : null;
}

export function eventFromState(input: {
  state: ReleaseTransactionState;
  ownerSequence: number;
  cursor: string;
  eventId: string;
  eventKind: CanonicalReleaseTransactionEvent['eventKind'];
  occurredAt: string;
  terminalOutcome: CanonicalReleaseTransactionEvent['terminalOutcome'];
  receipt: ReleaseReceipt | null;
  mirror: CanonicalReleaseTransactionEvent['mirror'];
}): CanonicalReleaseTransactionEvent {
  const receiptReference = input.receipt
    ? {
        digest: input.receipt.receiptDigest,
        invocationId: input.receipt.invocationId,
      }
    : null;
  return CanonicalReleaseTransactionEventSchema.parse({
    schema: 'canonical-release-transaction-event/v1',
    cursor: input.cursor,
    eventId: input.eventId,
    eventKind: input.eventKind,
    occurredAt: input.occurredAt,
    ownerSequence: input.ownerSequence,
    invocationId: input.state.invocationId,
    version: input.state.version,
    candidateSha: input.state.candidateSha,
    intentDigest: input.state.intentDigest,
    stage: input.state.state,
    transitionRevision: input.state.transitionRevision,
    transitionDigest: input.state.transitionDigest,
    previousTransitionDigest: input.state.previousTransitionDigest,
    plannedStages: input.state.plannedStages,
    suiteDigest: input.state.suiteDigest,
    releaseDigest: input.state.releaseDigest,
    receiptDigest: input.state.receiptDigest,
    channelStatementDigest: input.state.channelStatementDigest,
    channelRevision: input.state.channelRevision,
    terminalOutcome: input.terminalOutcome,
    receiptReference,
    logReferences: receiptLogReferences(input.receipt),
    mirror: input.mirror,
  });
}
