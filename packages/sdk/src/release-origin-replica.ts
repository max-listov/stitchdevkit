import path from 'node:path';
import { z } from 'zod';
import { durableFiles } from './durable-file.ts';
import { withOriginChannelAdmission } from './release-origin-admission.ts';
import type {
  ReleaseOriginManifest,
  ReleaseOriginReadOutcome,
} from './release-origin-contract.ts';
import { readReleaseOrigin } from './release-origin-read.ts';
import {
  copyImmutableOrThrow,
  copyVerifiedObject,
  DivergedFile,
} from './release-origin-replica-files.ts';
import {
  readOriginReplicationFloor,
  replicateOriginChannelChain,
} from './release-origin-replica-history.ts';
import {
  type OriginReplicaReceipt,
  OriginReplicaReceiptSchema,
  originReplicaReceiptPath,
  readHeldOriginReplicaReceipt,
  readOriginReplicaReceipt,
} from './release-origin-replica-receipt.ts';
import { replicateOriginRevocation } from './release-origin-replica-revocation.ts';
import {
  originReleaseManifestPath,
  originStableManifestPath,
} from './release-origin-storage.ts';
import { ReleaseVersionSchema } from './release-version.ts';
import { Sha256HexSchema, UtcInstantSchema } from './wire-primitives.ts';

/**
 * A copy of the signed origin that says which copy it is and how far behind.
 *
 * The origin is declared the canonical source and the mirror a witness, but the
 * store itself lived on exactly one machine. Measured across a fleet: the
 * publishing machine held 54 releases, a second machine held a structurally
 * complete store of two releases whose channel named a version twenty-eight
 * minors old, and a third held nothing at all. The middle one is the dangerous
 * shape — the directories are there, the trust key is beside it, the channel
 * statement is *honestly signed by the right key*, and from the outside it is
 * indistinguishable from a working origin. Binding a machine to it would make
 * every consumer there resolve a year-old version as authority, correctly.
 *
 * So a replica is never produced by copying a directory. It is produced by
 * verifying a source, refusing anything that moves the channel backwards, and
 * leaving a receipt that names the revision it holds and when it was taken.
 * Freshness is the channel revision and the signed `changedAt` of the head:
 * both are inside the signature, so a stale copy cannot claim to be current
 * without the key that made it.
 */

/**
 * How old a channel head may be before a reader is told the copy looks
 * abandoned. Generous on purpose: a month without a release is a quiet month,
 * not a broken replica, and the signal that actually catches a frozen store is
 * the revision — this one catches the store nobody syncs any more.
 */
const DEFAULT_ORIGIN_STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1_000;

export const OriginFreshnessSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('absent'),
    originRoot: z.string().min(1),
  }),
  z.strictObject({
    status: z.literal('unreadable'),
    originRoot: z.string().min(1),
    detail: z.string().min(1),
  }),
  z.strictObject({
    status: z.literal('readable'),
    originRoot: z.string().min(1),
    /** `replica` only when a receipt says so; a bare store speaks for itself. */
    role: z.enum(['source', 'replica']),
    channel: z.string().min(1),
    revision: z.number().int().positive(),
    version: ReleaseVersionSchema,
    changedAt: UtcInstantSchema,
    headAgeMs: z.number().int().nonnegative(),
    syncedAt: UtcInstantSchema.nullable(),
    /** The head has not moved for longer than the declared window. */
    stale: z.boolean(),
  }),
]);
export type OriginFreshness = z.infer<typeof OriginFreshnessSchema>;

/**
 * What a root currently offers, without installing anything from it.
 *
 * Installation already reports the channel version of a bound origin, which is
 * enough to see a frozen copy *after* the fact. This answers the same question
 * before anything is taken from it.
 */
export async function readOriginFreshness(input: {
  originRoot: string;
  publicKeyPem: string;
  now?: Date;
  staleAfterMs?: number;
  signal?: AbortSignal;
}): Promise<OriginFreshness> {
  input.signal?.throwIfAborted();
  const originRoot = path.resolve(input.originRoot);
  let head: ReleaseOriginReadOutcome;
  try {
    head = await readReleaseOrigin({
      originRoot,
      publicKeyPem: input.publicKeyPem,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return OriginFreshnessSchema.parse({
      status: 'unreadable',
      originRoot,
      detail: error instanceof Error ? error.message : String(error),
    });
  }
  if (head.status === 'not-found') {
    return OriginFreshnessSchema.parse({ status: 'absent', originRoot });
  }
  if (head.status !== 'ok' || head.channel === null) {
    return OriginFreshnessSchema.parse({
      status: 'unreadable',
      originRoot,
      detail: `channel head is ${head.status}`,
    });
  }
  const receiptRead = await readOriginReplicaReceipt(originRoot);
  if (receiptRead.status === 'unavailable') {
    return OriginFreshnessSchema.parse({
      status: 'unreadable',
      originRoot,
      detail: `replica receipt cannot be read: ${
        receiptRead.cause instanceof Error
          ? receiptRead.cause.message
          : String(receiptRead.cause)
      }`,
    });
  }
  const receipt = receiptRead.status === 'ok' ? receiptRead.receipt : null;
  const now = input.now ?? new Date();
  const headAgeMs = Math.max(0, now.getTime() - Date.parse(head.channel.changedAt));
  return OriginFreshnessSchema.parse({
    status: 'readable',
    originRoot,
    role: receipt === null ? 'source' : 'replica',
    channel: head.channel.channel,
    revision: head.channel.revision,
    version: head.channel.version,
    changedAt: head.channel.changedAt,
    headAgeMs,
    syncedAt: receipt?.syncedAt ?? null,
    stale: headAgeMs > (input.staleAfterMs ?? DEFAULT_ORIGIN_STALE_AFTER_MS),
  });
}

/** One sentence an operator can act on, for both roles. */
export function describeOriginFreshness(freshness: OriginFreshness): string {
  if (freshness.status === 'absent') {
    return `no signed origin store at ${freshness.originRoot}`;
  }
  if (freshness.status === 'unreadable') {
    return `signed origin store at ${freshness.originRoot} cannot be read: ${freshness.detail}`;
  }
  const days = Math.floor(freshness.headAgeMs / 86_400_000);
  const taken =
    freshness.syncedAt === null ? 'source store' : `replica synced ${freshness.syncedAt}`;
  return `${freshness.channel} at revision ${freshness.revision} offers ${freshness.version}, head ${days}d old (${taken})${freshness.stale ? ' — stale' : ''}`;
}

type OriginReplicationOutcome =
  | { status: 'replicated'; receipt: OriginReplicaReceipt; objects: number }
  | { status: 'already-current'; receipt: OriginReplicaReceipt }
  | { status: 'source-unusable'; source: ReleaseOriginReadOutcome }
  | { status: 'refused'; reason: string; heldRevision: number; offeredRevision: number }
  | { status: 'diverged'; file: string; detail: string };

/**
 * The revision this root already stands behind, whichever way it learned it.
 *
 * Both halves matter. A root that is itself a source has no receipt, so its own
 * channel head is the floor; a root that once held a higher revision and was
 * then handed an older tree has the receipt, and the receipt is the floor. Take
 * the larger: the case that produced this rule is a structurally valid store at
 * revision two sitting on a machine whose fleet was at fifty-three.
 *
 * A receipt that exists but cannot be read refuses with its cause: dropping it
 * would lower the floor to the head the same damaged root offers.
 */
export async function readOriginRevisionFloor(input: {
  originRoot: string;
  publicKeyPem: string;
  signal?: AbortSignal;
}): Promise<number> {
  input.signal?.throwIfAborted();
  const receipt = await readHeldOriginReplicaReceipt(input.originRoot);
  return readOriginReplicationFloor({
    ...input,
    highestRevisionSeen: receipt?.highestRevisionSeen ?? 0,
  });
}

/**
 * Take a verified copy of a signed origin into a local root.
 *
 * `sourceRoot` is any tree this process can read — a mount, a staging directory
 * a carrier just delivered, a second store on the same disk. The carrier is
 * deliberately not this function's business and is never trusted: the source is
 * verified before a byte is copied, every object is re-digested after landing,
 * and the target is verified again before it is allowed to claim a head. What
 * the carrier gets to do is move bytes; what decides authority is the key.
 */
export async function replicateReleaseOrigin(input: {
  sourceRoot: string;
  targetRoot: string;
  publicKeyPem: string;
  source: string;
  now?: Date;
  signal?: AbortSignal;
  maxBytes?: number;
  expectedStatementDigest?: string;
}): Promise<OriginReplicationOutcome> {
  return withOriginChannelAdmission(
    { originRoot: input.targetRoot, channel: 'stable', signal: input.signal },
    () => replicateUnderAdmission(input),
  );
}

async function replicateUnderAdmission(input: {
  sourceRoot: string;
  targetRoot: string;
  publicKeyPem: string;
  source: string;
  now?: Date;
  signal?: AbortSignal;
  maxBytes?: number;
  expectedStatementDigest?: string;
}): Promise<OriginReplicationOutcome> {
  input.signal?.throwIfAborted();
  const sourceRoot = path.resolve(input.sourceRoot);
  const targetRoot = path.resolve(input.targetRoot);
  const head = await readReleaseOrigin({
    originRoot: sourceRoot,
    publicKeyPem: input.publicKeyPem,
    signal: input.signal,
  });
  if (head.status !== 'ok' || head.channel === null) {
    if (head.status === 'revoked')
      await replicateOriginRevocation({
        sourceRoot,
        targetRoot,
        version: head.version,
        publicKeyPem: input.publicKeyPem,
        signal: input.signal,
      });
    return { status: 'source-unusable', source: head };
  }
  if (input.expectedStatementDigest !== undefined) {
    const expected = Sha256HexSchema.parse(input.expectedStatementDigest);
    if (head.channel.statementDigest !== expected) {
      return {
        status: 'refused',
        reason:
          'the source head changed after preflight; retry against the new signed head',
        heldRevision: 0,
        offeredRevision: head.channel.revision,
      };
    }
  }
  const bytes = [
    head.manifest.suiteManifest,
    ...head.manifest.suiteAssets,
    head.manifest.sourceArchive,
  ].reduce((sum, object) => sum + object.bytes, 0);
  if (
    input.maxBytes !== undefined &&
    (!Number.isSafeInteger(input.maxBytes) ||
      input.maxBytes < 1 ||
      bytes > input.maxBytes)
  )
    throw new Error('Origin replication exceeds the declared object byte limit');
  const floor = await readOriginRevisionFloor({
    originRoot: targetRoot,
    publicKeyPem: input.publicKeyPem,
    signal: input.signal,
  });
  if (head.channel.revision < floor) {
    return {
      status: 'refused',
      reason:
        'the offered channel is behind the one this root already holds, so replicating it would walk the channel backwards',
      heldRevision: floor,
      offeredRevision: head.channel.revision,
    };
  }
  const existing = await readHeldOriginReplicaReceipt(targetRoot);
  const now = input.now ?? new Date();
  const manifest: ReleaseOriginManifest = head.manifest;
  try {
    return await copyInto({
      sourceRoot,
      targetRoot,
      head,
      manifest,
      publicKeyPem: input.publicKeyPem,
      source: input.source,
      floor,
      existing,
      now,
      signal: input.signal,
    });
  } catch (error) {
    if (error instanceof DivergedFile) {
      return {
        status: 'diverged',
        file: error.file,
        detail:
          'this root already holds a different history under the same key, so the two cannot be merged; move the existing store aside deliberately before replicating into it',
      };
    }
    throw error;
  }
}

async function copyInto(input: {
  sourceRoot: string;
  targetRoot: string;
  head: Extract<ReleaseOriginReadOutcome, { status: 'ok' }>;
  manifest: ReleaseOriginManifest;
  publicKeyPem: string;
  source: string;
  floor: number;
  existing: OriginReplicaReceipt | null;
  now: Date;
  signal?: AbortSignal;
}): Promise<OriginReplicationOutcome> {
  const { sourceRoot, targetRoot, head, manifest, floor, existing, now } = input;
  if (head.channel === null) throw new Error('A verified head always carries a channel');
  /*
   * Objects first, then the release manifest, then the chain, then the head.
   * A copy interrupted anywhere leaves a target whose head is still the older
   * one it could already back, rather than a head pointing at bytes that have
   * not arrived.
   */
  let objects = 0;
  for (const object of [
    manifest.suiteManifest,
    ...manifest.suiteAssets,
    manifest.sourceArchive,
  ]) {
    input.signal?.throwIfAborted();
    const sourcePath = head.objectPaths[object.name];
    if (!sourcePath)
      throw new Error(`Verified source object is unavailable: ${object.name}`);
    if (
      await copyVerifiedObject({ sourcePath, targetRoot, object, signal: input.signal })
    )
      objects += 1;
  }
  await copyImmutableOrThrow(
    originReleaseManifestPath(sourceRoot, manifest.version),
    originReleaseManifestPath(targetRoot, manifest.version),
    { signal: input.signal },
  );
  await replicateOriginChannelChain({
    sourceRoot,
    targetRoot,
    channel: head.channel,
    publicKeyPem: input.publicKeyPem,
    signal: input.signal,
  });
  // A signed head does not include revocation state. Capture it again at the
  // publication boundary; a revoke observed after preflight must travel too.
  const revocationInput = {
    sourceRoot,
    targetRoot,
    version: manifest.version,
    manifest,
    publicKeyPem: input.publicKeyPem,
    signal: input.signal,
  };
  const revokedBeforePublication = await replicateOriginRevocation(revocationInput);
  if (revokedBeforePublication)
    return { status: 'source-unusable', source: revokedBeforePublication };
  input.signal?.throwIfAborted();
  await durableFiles.replace(
    `${JSON.stringify(head.channel, null, 2)}\n`,
    originStableManifestPath(targetRoot),
  );
  const revokedDuringPublication = await replicateOriginRevocation(revocationInput);
  if (revokedDuringPublication)
    return { status: 'source-unusable', source: revokedDuringPublication };
  const verified = await readReleaseOrigin({
    originRoot: targetRoot,
    publicKeyPem: input.publicKeyPem,
    signal: input.signal,
  });
  if (
    verified.status !== 'ok' ||
    verified.channel === null ||
    verified.channel.statementDigest !== head.channel.statementDigest
  ) {
    throw new Error(
      `Replicated origin does not verify at ${targetRoot}: ${verified.status}`,
    );
  }
  const receipt = OriginReplicaReceiptSchema.parse({
    schema: 'release-origin-replica/v1',
    keyId: manifest.producer.keyId,
    channel: head.channel.channel,
    revision: head.channel.revision,
    version: head.channel.version,
    releaseDigest: head.channel.releaseDigest,
    changedAt: head.channel.changedAt,
    syncedAt: now.toISOString(),
    highestRevisionSeen: Math.max(floor, head.channel.revision),
    source: input.source,
  });
  input.signal?.throwIfAborted();
  await durableFiles.replace(
    `${JSON.stringify(receipt, null, 2)}\n`,
    originReplicaReceiptPath(targetRoot),
  );
  if (existing?.revision === receipt.revision && objects === 0) {
    return { status: 'already-current', receipt };
  }
  return { status: 'replicated', receipt, objects };
}
