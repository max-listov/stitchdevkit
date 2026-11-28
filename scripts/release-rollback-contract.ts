import { constants } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalDigest,
  Sha256HexSchema,
  signReleaseOriginValue,
  UtcInstantSchema,
  verifyReleaseOriginValue,
} from 'stitchdevkit';
import { z } from 'zod';
import { durableFiles } from '../packages/sdk/src/durable-file.ts';
import { isMissing } from '../packages/sdk/src/fs-presence.ts';
import { publishImmutableManifest } from '../packages/sdk/src/release-origin-storage-write.ts';
import { ReleaseVersionSchema } from '../packages/sdk/src/release-version.ts';

export const RollbackRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  fromVersion: ReleaseVersionSchema,
  fromReleaseDigest: Sha256HexSchema,
  targetVersion: ReleaseVersionSchema,
  targetReleaseDigest: Sha256HexSchema,
  reason: z.string().min(1).max(2_000),
  requestedAt: UtcInstantSchema,
  verificationAt: UtcInstantSchema,
});

export const RollbackReceiptContentSchema = z.strictObject({
  schemaVersion: z.literal(1),
  operation: z.literal('rollback'),
  channel: z.literal('stable'),
  fromVersion: ReleaseVersionSchema,
  fromReleaseDigest: Sha256HexSchema,
  targetVersion: ReleaseVersionSchema,
  targetReleaseDigest: Sha256HexSchema,
  reason: z.string().min(1).max(2_000),
  requestedAt: UtcInstantSchema,
});

export const RollbackReceiptSchema = z.strictObject({
  ...RollbackReceiptContentSchema.shape,
  receiptDigest: Sha256HexSchema,
  channelRevision: z.number().int().positive(),
  channelStatementDigest: Sha256HexSchema,
  verifiedAt: UtcInstantSchema,
  signature: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/),
});

export async function readRootOwnedRollbackText(
  file: string,
  maxBytes = 65_536,
  expectedUid = 0,
): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.uid !== expectedUid ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o022) !== 0 ||
      metadata.size < 1 ||
      metadata.size > maxBytes
    ) {
      throw new Error(`Root-owned rollback file contract failed: ${file}`);
    }
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

export async function readRootOwnedRollbackJson(
  file: string,
  expectedUid = 0,
): Promise<unknown> {
  return JSON.parse(await readRootOwnedRollbackText(file, 65_536, expectedUid));
}

export async function publishAndVerifyRollbackReceipt(input: {
  content: z.infer<typeof RollbackReceiptContentSchema>;
  receiptDigest: string;
  channelRevision: number;
  channelStatementDigest: string;
  verifiedAt: string;
  privateKeyPem: string;
  publicKeyPem: string;
  rollbackRoot: string;
  expectedUid?: number;
}): Promise<z.infer<typeof RollbackReceiptSchema>> {
  const signed = {
    ...input.content,
    receiptDigest: input.receiptDigest,
    channelRevision: input.channelRevision,
    channelStatementDigest: input.channelStatementDigest,
    verifiedAt: input.verifiedAt,
  };
  const expected = RollbackReceiptSchema.parse({
    ...signed,
    signature: signReleaseOriginValue(signed, input.privateKeyPem),
  });
  await mkdir(input.rollbackRoot, { recursive: true });
  const receiptFile = path.join(
    input.rollbackRoot,
    `${input.channelRevision.toString().padStart(12, '0')}.json`,
  );
  let existing: z.infer<typeof RollbackReceiptSchema>;
  try {
    existing = RollbackReceiptSchema.parse(
      await readRootOwnedRollbackJson(receiptFile, input.expectedUid),
    );
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
    const stagedReceipt = `${receiptFile}.${process.pid}.next`;
    await durableFiles.replace(`${JSON.stringify(expected, null, 2)}\n`, stagedReceipt);
    try {
      await publishImmutableManifest(stagedReceipt, receiptFile);
    } finally {
      await rm(stagedReceipt, { force: true });
    }
    existing = RollbackReceiptSchema.parse(
      await readRootOwnedRollbackJson(receiptFile, input.expectedUid),
    );
  }
  const { signature, ...signedExisting } = existing;
  if (
    canonicalDigest(input.content) !== input.receiptDigest ||
    existing.receiptDigest !== input.receiptDigest ||
    existing.channelRevision !== input.channelRevision ||
    existing.channelStatementDigest !== input.channelStatementDigest ||
    canonicalDigest(signedExisting) !== canonicalDigest(signed) ||
    !verifyReleaseOriginValue(signedExisting, signature, input.publicKeyPem)
  ) {
    throw new Error('Durable rollback receipt failed independent verification');
  }
  return existing;
}
