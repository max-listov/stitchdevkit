import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { canonicalJson, Sha256HexSchema } from '../../../src/index.ts';
import { ReleaseLifecycleReceiptSchema } from '../engine/outcome-schema.ts';
import { openReleaseReceiptArtifact } from '../engine/receipt-artifact.ts';
import {
  ObservationEventInputSchema,
  readObservationJournalRecord,
} from '../node/observation/observation-journal.ts';
import { ReleaseVerifiedEventV4Schema } from './verified-release-event.ts';

export const VerifiedReleaseReceiptReadInputSchema = z.strictObject({
  cursor: z.string().regex(/^v1-[0-9]{20}$/),
  sha256: Sha256HexSchema,
  attemptId: z.uuid(),
  maxBytes: z.number().int().min(1_024).max(1_048_576).default(262_144),
});
type VerifiedReleaseReceiptReadInput = z.input<
  typeof VerifiedReleaseReceiptReadInputSchema
>;

export const VerifiedReleaseReceiptReadResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    sha256: Sha256HexSchema,
    attemptId: z.uuid(),
    receiptSchemaVersion: z.literal(3),
    bytes: z.string(),
  }),
  z.strictObject({ status: z.literal('unknown-digest') }),
  z.strictObject({
    status: z.literal('expired-retention'),
    reason: z.literal('attempt-overwritten').optional(),
  }),
  z.strictObject({
    status: z.literal('oversized'),
    maxBytes: z.number().int().positive(),
    observedBytes: z.number().int().nonnegative(),
  }),
  z.strictObject({
    status: z.literal('digest-mismatch'),
    expectedSha256: Sha256HexSchema,
    actualSha256: Sha256HexSchema,
  }),
  z.strictObject({ status: z.literal('corrupt-event') }),
  z.strictObject({ status: z.literal('invalid-receipt') }),
]);
type VerifiedReleaseReceiptReadResult = z.infer<
  typeof VerifiedReleaseReceiptReadResultSchema
>;

export type VerifiedReleaseReceiptReader = (
  input: VerifiedReleaseReceiptReadInput,
) => Promise<VerifiedReleaseReceiptReadResult>;

/**
 * Read only the receipt referenced by one retained v2/v3 event. The caller controls
 * no filesystem path; cursor + digest + attempt bind the exact evidence.
 */
async function readVerifiedReleaseReceipt(
  runtimeRoot: string,
  rawInput: VerifiedReleaseReceiptReadInput,
): Promise<VerifiedReleaseReceiptReadResult> {
  const input = VerifiedReleaseReceiptReadInputSchema.parse(rawInput);
  const journal = await readObservationJournalRecord({
    runtimeRoot,
    cursor: input.cursor,
  });
  if (journal.status === 'expired-retention') {
    return { status: 'expired-retention' };
  }
  if (journal.status === 'not-found') return { status: 'unknown-digest' };
  if (journal.status === 'corrupt-record') return { status: 'corrupt-event' };
  const event = ReleaseVerifiedEventV4Schema.safeParse(
    ObservationEventInputSchema.parse(journal.record),
  );
  if (
    !event.success ||
    event.data.payload.receipt.sha256 !== input.sha256 ||
    event.data.payload.receipt.attemptId !== input.attemptId
  ) {
    return { status: 'unknown-digest' };
  }

  const receiptsRoot = path.join(runtimeRoot, 'state/runtime/receipts');
  const artifact = await openReleaseReceiptArtifact(
    receiptsRoot,
    input.attemptId,
    input.sha256,
    event.data.sha,
  );
  if (!artifact) return { status: 'expired-retention' };
  const { handle } = artifact;
  try {
    const receiptStat = await handle.stat();
    if (!receiptStat.isFile()) return { status: 'invalid-receipt' };
    if (receiptStat.size > input.maxBytes) {
      return {
        status: 'oversized',
        maxBytes: input.maxBytes,
        observedBytes: receiptStat.size,
      };
    }
    const bytes = await handle.readFile('utf8');
    const actualSha256 = sha256Hex(bytes);
    if (actualSha256 !== input.sha256) {
      if (artifact.namedBySha) {
        const latest = ReleaseLifecycleReceiptSchema.safeParse(JSON.parse(bytes));
        if (
          latest.success &&
          latest.data.sha === event.data.sha &&
          latest.data.attemptId !== input.attemptId
        )
          return { status: 'expired-retention', reason: 'attempt-overwritten' };
      }
      return {
        status: 'digest-mismatch',
        expectedSha256: input.sha256,
        actualSha256,
      };
    }
    const receipt = ReleaseLifecycleReceiptSchema.safeParse(JSON.parse(bytes));
    if (
      !receipt.success ||
      receipt.data.attemptId !== input.attemptId ||
      receipt.data.sha !== event.data.sha
    ) {
      return { status: 'invalid-receipt' };
    }
    if (
      event.data.invocationId !== receipt.data.invocationId ||
      canonicalJson(event.data.observation) !== canonicalJson(receipt.data.observation) ||
      event.data.payload.verifiedAt !== receipt.data.verifiedAt ||
      event.data.payload.servingDigest !== receipt.data.servingDigest ||
      canonicalJson(event.data.payload.publication) !==
        canonicalJson(receipt.data.publication)
    ) {
      return { status: 'invalid-receipt' };
    }
    return {
      status: 'ok',
      sha256: actualSha256,
      attemptId: receipt.data.attemptId,
      receiptSchemaVersion: receipt.data.schemaVersion,
      bytes,
    };
  } catch (error) {
    if (error instanceof SyntaxError) return { status: 'invalid-receipt' };
    throw error;
  } finally {
    await handle.close();
  }
}

/** Bind the trusted owner root once; remote read requests contain no path. */
export function createVerifiedReleaseReceiptReader(input: {
  runtimeRoot: string;
}): VerifiedReleaseReceiptReader {
  const runtimeRoot = path.resolve(z.string().min(1).parse(input.runtimeRoot));
  return (reference) => readVerifiedReleaseReceipt(runtimeRoot, reference);
}
