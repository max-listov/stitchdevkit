import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { ReleaseLifecycleReceiptSchema } from './outcome-schema.ts';

/** Attempt and complete byte digest name immutable evidence; SHA names only the latest view. */
export function releaseReceiptArtifactPath(
  receiptsRoot: string,
  attemptId: string,
  sha256: string,
): string {
  return path.join(
    receiptsRoot,
    'artifacts',
    z.uuid().parse(attemptId),
    `${Sha256HexSchema.parse(sha256)}.json`,
  );
}

export async function preserveReleaseReceiptArtifact(
  receiptsRoot: string,
  bytes: string,
): Promise<void> {
  const receipt = ReleaseLifecycleReceiptSchema.parse(JSON.parse(bytes));
  const sha256 = sha256Hex(bytes);
  const file = releaseReceiptArtifactPath(receiptsRoot, receipt.attemptId, sha256);
  const prior = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (prior !== null) {
    if (prior !== bytes)
      throw new Error('Immutable release receipt artifact differs from its digest');
    return;
  }
  await mkdirExactMode(path.dirname(file), { recursive: true, mode: 0o750 });
  await writeFileAtomic(file, bytes, { mode: 0o640, durability: 'directory' });
}

export async function openReleaseReceiptArtifact(
  receiptsRoot: string,
  attemptId: string,
  sha256: string,
  receiptSha: string,
) {
  const exact = await open(
    releaseReceiptArtifactPath(receiptsRoot, attemptId, sha256),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (exact) return { handle: exact, namedBySha: false };
  const bySha = await open(
    path.join(receiptsRoot, `${receiptSha}.json`),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  return bySha ? { handle: bySha, namedBySha: true } : null;
}
