import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { canonicalDigest } from '../../../src/index.ts';
import { ReleaseLifecycleReceiptSchema } from '../engine/outcome-schema.ts';
import {
  ObservationEventInputSchema,
  type ObservationJournalRecord,
} from '../node/observation/observation-event-input.ts';
import {
  appendObservationEvent,
  readObservationEventById,
} from '../node/observation/observation-journal.ts';
import { assertReleaseContentIdentity } from './content-contract.ts';
import {
  buildDeployTimingBreakdown,
  type ReleaseVerifiedEventV4,
  ReleaseVerifiedEventV4Schema,
  StrictReleaseVerifiedEventV4Schema,
} from './verified-release-event-contract.ts';

export async function projectVerifiedReleaseEvent(input: {
  receiptPath: string;
}): Promise<ReleaseVerifiedEventV4 | null> {
  const bytes = await readFile(input.receiptPath, 'utf8');
  const receipt = ReleaseLifecycleReceiptSchema.parse(JSON.parse(bytes));
  assertReleaseContentIdentity(receipt.releaseContent, {
    sha: receipt.sha,
    ...(receipt.productRelease
      ? {
          unitId: receipt.productRelease.release.unit.id,
          version: receipt.productRelease.release.version,
        }
      : {}),
  });
  if (!receipt.observation || !receipt.invocationId) return null;
  const receiptDigest = sha256Hex(bytes);
  const eventId = `release-verified-${canonicalDigest({ attemptId: receipt.attemptId, status: receipt.status })}`;
  const durationMs =
    receipt.stages.reduce((sum, stage) => sum + stage.durationMs, 0) +
    receipt.freshVerification.durationMs;
  return StrictReleaseVerifiedEventV4Schema.parse({
    eventId,
    eventType: 'release.verified/v4',
    occurredAt: receipt.verifiedAt,
    observation: receipt.observation,
    invocationId: receipt.invocationId,
    attemptId: receipt.attemptId,
    sha: receipt.sha,
    payload: {
      schemaVersion: 4,
      command: 'deploy',
      ...(receipt.actor ? { actor: receipt.actor } : {}),
      ...(receipt.attemptNumber !== undefined
        ? { attemptNumber: receipt.attemptNumber }
        : {}),
      ...(receipt.database.migrations ? { migrations: receipt.database.migrations } : {}),
      timing: buildDeployTimingBreakdown({
        stages: receipt.stages,
        freshVerificationDurationMs: receipt.freshVerification.durationMs,
        prepareOperations: receipt.prepareOperations,
        gateEvidence: receipt.gateEvidence,
        ...(receipt.operatorTiming ? { operatorTiming: receipt.operatorTiming } : {}),
      }),
      receipt: {
        schemaVersion: 1,
        sha256: receiptDigest,
        attemptId: receipt.attemptId,
      },
      previousSha: receipt.previousSha,
      candidate: { digest: receipt.candidateDigest, reused: receipt.candidateReused },
      verifiedAt: receipt.verifiedAt,
      durationMs,
      plannedStages: receipt.plannedStages,
      stages: receipt.stages,
      availability: receipt.availability,
      processActivation: receipt.processActivation,
      servingDigest: receipt.servingDigest,
      publication: receipt.publication,
      ...(receipt.productRelease ? { productRelease: receipt.productRelease } : {}),
      releaseIntent: receipt.releaseIntent,
      releaseContent: receipt.releaseContent,
    },
  });
}

/** Reads the already durable receipt; retry is idempotent by deterministic eventId. */
export async function appendVerifiedReleaseEventFromReceipt(input: {
  runtimeRoot: string;
  receiptPath: string;
}): Promise<ObservationJournalRecord | null> {
  const event = await projectVerifiedReleaseEvent({ receiptPath: input.receiptPath });
  if (!event) return null;
  const existing = await readObservationEventById(input.runtimeRoot, event.eventId);
  if (existing) {
    const verified = ReleaseVerifiedEventV4Schema.parse(
      ObservationEventInputSchema.parse(existing),
    );
    if (
      verified.attemptId !== event.attemptId ||
      verified.sha !== event.sha ||
      verified.payload.receipt.sha256 !== event.payload.receipt.sha256
    ) {
      throw new Error(`Verified release event identity collision: ${event.eventId}`);
    }
    return existing;
  }
  return appendObservationEvent(input.runtimeRoot, event);
}

export async function reconcileVerifiedReleaseEvents(runtimeRoot: string): Promise<{
  inspected: number;
  appended: number;
  skipped: number;
  failures: Array<{ receipt: string; detail: string }>;
}> {
  const receiptsRoot = path.join(runtimeRoot, 'state/runtime/receipts');
  let names: string[] = [];
  try {
    names = (await readdir(receiptsRoot)).filter((name) => name.endsWith('.json')).sort();
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  let appended = 0;
  let skipped = 0;
  const failures: Array<{ receipt: string; detail: string }> = [];
  for (const name of names) {
    const receiptPath = path.join(receiptsRoot, name);
    try {
      const record = await appendVerifiedReleaseEventFromReceipt({
        runtimeRoot,
        receiptPath,
      });
      if (record) appended += 1;
      else skipped += 1;
    } catch (error) {
      failures.push({
        receipt: name,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { inspected: names.length, appended, skipped, failures };
}
