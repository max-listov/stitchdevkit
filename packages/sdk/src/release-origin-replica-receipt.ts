import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile } from './bounded-file.ts';
import { isMissing } from './fs-presence.ts';
import { ReleaseVersionSchema } from './release-version.ts';
import { Sha256HexSchema, UtcInstantSchema } from './wire-primitives.ts';

export const OriginReplicaReceiptSchema = z.strictObject({
  schema: z.literal('release-origin-replica/v1'),
  keyId: Sha256HexSchema,
  channel: z.string().regex(/^[a-z0-9-]+$/),
  revision: z.number().int().positive(),
  version: ReleaseVersionSchema,
  releaseDigest: Sha256HexSchema,
  /** The signed timestamp of the head this replica holds. */
  changedAt: UtcInstantSchema,
  /** When this machine last took a copy, which the signature cannot say. */
  syncedAt: UtcInstantSchema,
  /** The highest revision this root has held, retained across process restarts. */
  highestRevisionSeen: z.number().int().positive(),
  /** A free label naming what carried the bytes, for the operator reading it. */
  source: z.string().min(1).max(512),
});
export type OriginReplicaReceipt = z.infer<typeof OriginReplicaReceiptSchema>;

export function originReplicaReceiptPath(originRoot: string): string {
  return path.join(path.resolve(originRoot), 'replica.json');
}

/**
 * What a root says about its own replica receipt.
 *
 * `absent` is only a missing file: that root is a source, or has never replicated, and
 * has no receipt floor. A receipt that exists but cannot be read, parsed or validated is
 * `unavailable`, never `absent`, because treating it as absent would drop the
 * anti-rollback floor exactly when the receipt is the thing that is damaged.
 */
type OriginReplicaReceiptRead =
  | { status: 'absent' }
  | { status: 'ok'; receipt: OriginReplicaReceipt }
  | { status: 'unavailable'; cause: unknown };

export async function readOriginReplicaReceipt(
  originRoot: string,
): Promise<OriginReplicaReceiptRead> {
  let raw: string;
  try {
    raw = await readBoundedRegularFile(originReplicaReceiptPath(originRoot));
  } catch (cause) {
    if (isMissing(cause)) return { status: 'absent' };
    return { status: 'unavailable', cause };
  }
  try {
    return { status: 'ok', receipt: OriginReplicaReceiptSchema.parse(JSON.parse(raw)) };
  } catch (cause) {
    return { status: 'unavailable', cause };
  }
}

/** The receipt this root holds, or `null` when it has none; an unreadable receipt refuses with its cause. */
export async function readHeldOriginReplicaReceipt(
  originRoot: string,
): Promise<OriginReplicaReceipt | null> {
  const read = await readOriginReplicaReceipt(originRoot);
  if (read.status === 'unavailable')
    throw new Error('release-origin-replica-receipt-unavailable', { cause: read.cause });
  return read.status === 'ok' ? read.receipt : null;
}
