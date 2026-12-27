import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { withEvidenceRecordWrite } from '../node/release/evidence-write-lock.ts';
import {
  type ReleaseLifecycleReceipt,
  ReleaseLifecycleReceiptSchema,
} from './outcome-schema.ts';
import { preserveReleaseReceiptArtifact } from './receipt-artifact.ts';

export async function writeReleaseLifecycleReceipt(
  receiptPath: string,
  input: ReleaseLifecycleReceipt,
): Promise<void> {
  const receipt = ReleaseLifecycleReceiptSchema.parse(input);
  return withEvidenceRecordWrite(receiptPath, async () => {
    await mkdirExactMode(path.dirname(receiptPath), { mode: 0o750, recursive: true });
    const prior = await readFile(receiptPath, 'utf8').catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (prior !== null)
      await preserveReleaseReceiptArtifact(path.dirname(receiptPath), prior);
    const bytes = `${JSON.stringify(receipt, null, 2)}\n`;
    await preserveReleaseReceiptArtifact(path.dirname(receiptPath), bytes);
    await writeFileAtomic(receiptPath, bytes, {
      mode: 0o640,
    });
  });
}
