import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import {
  type CanonicalReleaseTransactionEvent,
  CanonicalReleaseTransactionEventSchema,
  type CanonicalReleaseTransactionReadOutcome,
  canonicalDigest,
  type ReleaseReceipt,
  ReleaseReceiptContentSchema,
  ReleaseReceiptSchema,
  ReleaseTransactionCursorSchema,
  type ReleaseTransactionLogReadOutcome,
  type ReleaseTransactionReceiptReadOutcome,
  Sha256HexSchema,
} from 'stitchdevkit';
import { z } from 'zod';
import {
  CorruptExistingObservationRecordError,
  eventFiles,
  exactEvent,
  findEventIndex,
  opaque,
  readOwned,
  transactionRoot,
} from './observation-files.ts';

const ReadInputSchema = z.strictObject({
  after: ReleaseTransactionCursorSchema.nullable(),
  limit: z.number().int().min(1).max(100),
  maxBytes: z.number().int().min(16_384).max(1_048_576),
  /**
   * Materialize outstanding controller outcomes before reading.
   *
   * On by default for the first page, because a single read must not miss a
   * durable transition that has happened. Off for the second and later pages
   * of one walk: reconciliation inventories the owner lane once, and anything
   * appended during the walk sits after the cursor for the next walk.
   */
  reconcile: z.boolean(),
});

/**
 * A refusal that says why.
 *
 * `unavailable` swallowed its own cause: a missing lane, an unreadable file, a
 * reconciliation that threw and a record that would not parse all arrived at
 * the caller as one word, and the only way to learn more was to edit this file.
 */
function unavailableBecause(error: unknown): CanonicalReleaseTransactionReadOutcome {
  return {
    status: 'unavailable',
    detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
  };
}

const ReferenceInputSchema = z.strictObject({
  cursor: ReleaseTransactionCursorSchema,
  digest: Sha256HexSchema,
  invocationId: z.uuid(),
});

const ReceiptInputSchema = ReferenceInputSchema.extend({
  maxBytes: z.number().int().min(1).max(1_048_576),
}).strict();

const LogInputSchema = ReferenceInputSchema.extend({
  after: ReleaseTransactionCursorSchema.nullable(),
  maxBytes: z.number().int().min(1).max(1_048_576),
  maxLines: z.number().int().min(1).max(1_000),
}).strict();

/** The reads of the canonical observation lane: events after a cursor, one receipt, one log. */
export function createObservationReads(context: {
  stateRoot: string;
  root: string;
  expectedUid: number;
  /** Brings the lane up to date before the first page of a walk is read. */
  reconcile: () => Promise<void>;
}) {
  const { root, expectedUid, reconcile } = context;
  async function read(args: {
    after?: string | null;
    limit?: number;
    maxBytes?: number;
    reconcile?: boolean;
  }): Promise<CanonicalReleaseTransactionReadOutcome> {
    if (args.after && !ReleaseTransactionCursorSchema.safeParse(args.after).success) {
      return { status: 'expired-cursor' };
    }
    const parsed = ReadInputSchema.parse({
      after: args.after ?? null,
      limit: args.limit ?? 50,
      maxBytes: args.maxBytes ?? 262_144,
      reconcile: args.reconcile ?? true,
    });
    try {
      if (parsed.reconcile) await reconcile();
      const files = await eventFiles(root);
      let start = 0;
      if (parsed.after) {
        const index = await findEventIndex(files, parsed.after, expectedUid);
        if (index === -1) return { status: 'expired-cursor' };
        start = index + 1;
      }
      const candidates = files.slice(start, start + parsed.limit);
      const selected: Array<{ sequence: number; file: string }> = [];
      let selectedBytes = 0;
      for (const candidate of candidates) {
        const raw = await readOwned(candidate.file, expectedUid);
        const nextBytes = Buffer.byteLength(raw);
        if (selectedBytes + nextBytes > parsed.maxBytes) break;
        selected.push(candidate);
        selectedBytes += nextBytes;
      }
      if (selected.length === 0 && candidates.length > 0) {
        return { status: 'corrupt-record', cursor: null };
      }
      if (start === 0 && selected[0] && selected[0].sequence !== 1) {
        return { status: 'gap', expectedSequence: 1 };
      }
      const events: CanonicalReleaseTransactionEvent[] = [];
      for (const [index, entry] of selected.entries()) {
        const previous = selected[index - 1] ?? files[start - 1];
        if (previous && entry.sequence !== previous.sequence + 1) {
          return { status: 'gap', expectedSequence: previous.sequence + 1 };
        }
        try {
          events.push(
            CanonicalReleaseTransactionEventSchema.parse(
              JSON.parse(await readOwned(entry.file, expectedUid)),
            ),
          );
        } catch {
          return { status: 'corrupt-record', cursor: null };
        }
      }
      return {
        status: 'ok',
        events,
        nextCursor: events.at(-1)?.cursor ?? parsed.after,
      };
    } catch (error) {
      if (error instanceof CorruptExistingObservationRecordError) {
        return { status: 'corrupt-record', cursor: null };
      }
      return unavailableBecause(error);
    }
  }

  async function readReceipt(args: {
    cursor: string;
    digest: string;
    invocationId: string;
    maxBytes?: number;
  }): Promise<ReleaseTransactionReceiptReadOutcome> {
    if (!ReleaseTransactionCursorSchema.safeParse(args.cursor).success) {
      return { status: 'expired' };
    }
    const parsed = ReceiptInputSchema.parse({
      ...args,
      maxBytes: args.maxBytes ?? 1_048_576,
    });
    const event = await exactEvent(root, parsed.cursor, expectedUid);
    if (!event) return { status: 'expired' };
    if (
      event.invocationId !== parsed.invocationId ||
      event.receiptReference?.digest !== parsed.digest ||
      event.receiptReference.invocationId !== parsed.invocationId
    ) {
      return { status: 'unknown-reference' };
    }
    const receiptFile = path.join(
      transactionRoot(context.stateRoot, event.version),
      'receipt.json',
    );
    const bytes = await readOwned(receiptFile, expectedUid, parsed.maxBytes).catch(
      async () => {
        // tolerates: a receipt whose size cannot be read is not called oversized; it falls through to the explicit 'unavailable' status below.
        const metadata = await lstat(receiptFile).catch(() => null);
        return metadata?.isFile() && metadata.size > parsed.maxBytes ? 'oversized' : null;
      },
    );
    if (bytes === 'oversized') return { status: 'oversized' };
    if (bytes === null) return { status: 'unavailable' };
    let receipt: ReleaseReceipt;
    try {
      receipt = ReleaseReceiptSchema.parse(JSON.parse(bytes));
    } catch {
      return { status: 'invalid-receipt' };
    }
    const content = ReleaseReceiptContentSchema.parse(receipt);
    if (
      canonicalDigest(content) !== parsed.digest ||
      receipt.receiptDigest !== parsed.digest
    ) {
      return { status: 'digest-mismatch' };
    }
    if (
      receipt.invocationId !== event.invocationId ||
      receipt.channelRevision !== event.channelRevision ||
      receipt.channelStatementDigest !== event.channelStatementDigest
    ) {
      return { status: 'invalid-receipt' };
    }
    return { status: 'ok', digest: parsed.digest, bytes, receipt };
  }

  async function readLog(args: {
    cursor: string;
    digest: string;
    invocationId: string;
    after?: string | null;
    maxBytes?: number;
    maxLines?: number;
  }): Promise<ReleaseTransactionLogReadOutcome> {
    if (!ReleaseTransactionCursorSchema.safeParse(args.cursor).success) {
      return { status: 'expired' };
    }
    if (args.after && !ReleaseTransactionCursorSchema.safeParse(args.after).success) {
      return { status: 'unknown-reference' };
    }
    const parsed = LogInputSchema.parse({
      ...args,
      after: args.after ?? null,
      maxBytes: args.maxBytes ?? 65_536,
      maxLines: args.maxLines ?? 200,
    });
    const event = await exactEvent(root, parsed.cursor, expectedUid);
    if (!event) return { status: 'expired' };
    if (event.invocationId !== parsed.invocationId) {
      return { status: 'unknown-reference' };
    }
    const reference = event.logReferences.find((entry) => entry.digest === parsed.digest);
    if (!reference) return { status: 'unknown-reference' };
    const logIndex = [
      'bun install --frozen-lockfile',
      'bun run gates',
      'bun run release:smoke',
    ].indexOf(reference.command);
    if (logIndex < 0) return { status: 'unknown-reference' };
    try {
      const bytes = await readOwned(
        path.join(
          transactionRoot(context.stateRoot, event.version),
          'logs',
          `${logIndex + 1}.log`,
        ),
        expectedUid,
        1_048_576,
      );
      if (createHash('sha256').update(bytes).digest('hex') !== parsed.digest) {
        return { status: 'digest-mismatch' };
      }
      const lines = bytes.split(/(?<=\n)/);
      let start = 0;
      if (parsed.after) {
        const found = lines.findIndex(
          (_line, index) =>
            opaque({ eventId: event.eventId, digest: parsed.digest, offset: index }) ===
            parsed.after,
        );
        if (found < 0) return { status: 'unknown-reference' };
        start = found;
      }
      let output = '';
      let consumed = 0;
      while (start + consumed < lines.length && consumed < parsed.maxLines) {
        const line = lines[start + consumed];
        if (line === undefined) break;
        if (Buffer.byteLength(output + line) > parsed.maxBytes) break;
        output += line;
        consumed += 1;
      }
      if (consumed === 0 && start < lines.length) return { status: 'oversized' };
      const nextOffset = start + consumed;
      return {
        status: 'ok',
        digest: parsed.digest,
        bytes: output,
        lines: consumed,
        next:
          nextOffset < lines.length
            ? opaque({
                eventId: event.eventId,
                digest: parsed.digest,
                offset: nextOffset,
              })
            : null,
      };
    } catch {
      return { status: 'unavailable' };
    }
  }

  return { read, readReceipt, readLog };
}
