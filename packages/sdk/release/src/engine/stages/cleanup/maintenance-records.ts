import path from 'node:path';
import { canonicalDigest } from '../../../../../src/canonical-json.ts';
import { readDirentsOrEmpty } from '../../../../../src/fs-presence.ts';
import { GitShaSchema } from '../../../../../src/wire-primitives.ts';
import { DatabaseMaintenanceRecoveryReceiptSchema } from '../../../deployment/database-maintenance-recovery-contract.ts';
import { operatorLine } from '../../command-output.ts';
import {
  maintenanceRecoveryPaths,
  readMaintenanceRecoveryDocument,
} from '../../database-maintenance-recovery-source.ts';
import {
  maintenancePath,
  readDatabaseMaintenanceEvidence,
} from '../../database-maintenance-state.ts';
import { quarantineTarget } from './quarantine.ts';
import type { CleanupRun } from './run.ts';

/**
 * Retires the database maintenance record of every release that is no longer kept, with the
 * recovery proof that closed it.
 *
 * Admission reads every record of the root (`assertNoConflictingMaintenance`), so a record that
 * outlives its release is read again by each release after it, for as long as the root lives.
 * One whose maintenance ended — `exited`, or `manual-required` closed by a verified recovery, which
 * reads as `exited` — blocks nothing, and leaves with its release: the record, the recovery pointer,
 * its receipt and the metadata snapshot kept for it. One that is still open keeps blocking releases
 * until it is recovered, which is what it is for; so does one whose status cannot be read, since
 * admission would refuse it as well.
 */
async function retire(run: CleanupRun, sha: string, target: string): Promise<void> {
  await quarantineTarget(run, {
    target,
    artifactId: `maintenance:${sha}`,
    expectedIdentity: canonicalDigest({ maintenance: sha, target }),
  });
}

/**
 * The recovery evidence of a release that keeps no maintenance record: its pointer, every receipt
 * of its recoveries (a failed one included — nothing reads it once the record is gone) and the
 * metadata kept for it. A release that is kept, or still has a record, keeps all of it, and metadata
 * kept for a predecessor stays while a surviving record's receipt names it as the release it served from.
 */
async function retireRecoveryEvidence(
  run: CleanupRun,
  keep: ReadonlySet<string>,
  records: string,
): Promise<void> {
  const owned = new Set(
    (await readDirentsOrEmpty(records))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name.slice(0, -5)),
  );
  const orphan = (sha: string) => !keep.has(sha) && !owned.has(sha);
  const { root, receipts } = maintenanceRecoveryPaths(run.options);
  const read = await Promise.all(
    (await readDirentsOrEmpty(receipts))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map(async (entry) => ({
        file: path.join(receipts, entry.name),
        receipt: await readMaintenanceRecoveryDocument(receipts, entry.name)
          .then(({ value }) => DatabaseMaintenanceRecoveryReceiptSchema.safeParse(value))
          .then((parsed) => (parsed.success ? parsed.data : null))
          // tolerates: a receipt that cannot be read names no release, so it stays rather than be guessed at.
          .catch(() => null),
      })),
  );
  /* A record that stays may hold the metadata kept for the predecessor it served from. */
  const held = new Set(
    read.flatMap(({ receipt }) =>
      receipt && !orphan(receipt.source.sha) && receipt.source.servingSha
        ? [receipt.source.servingSha]
        : [],
    ),
  );
  for (const { file, receipt } of read)
    if (receipt && orphan(receipt.source.sha))
      await retire(run, receipt.source.sha, file);
  for (const entry of await readDirentsOrEmpty(root)) {
    const sha = GitShaSchema.safeParse(entry.name.replace(/\.json$/, ''));
    if (entry.isFile() && sha.success && orphan(sha.data))
      await retire(run, sha.data, path.join(root, entry.name));
  }
  for (const entry of await readDirentsOrEmpty(path.join(root, 'sources'))) {
    const sha = GitShaSchema.safeParse(entry.name);
    if (entry.isDirectory() && sha.success && orphan(sha.data) && !held.has(sha.data))
      await retire(run, sha.data, path.join(root, 'sources', entry.name));
  }
}

export async function retireMaintenanceRecords(
  run: CleanupRun,
  keep: ReadonlySet<string>,
): Promise<string[]> {
  const { options } = run;
  const records = path.dirname(maintenancePath(options));
  const retired: string[] = [];
  for (const entry of await readDirentsOrEmpty(records)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const sha = GitShaSchema.safeParse(entry.name.slice(0, -5));
    if (!sha.success || keep.has(sha.data)) continue;
    // tolerates: a record whose status cannot be read is not proven ended, so it stays for admission to refuse.
    const evidence = await readDatabaseMaintenanceEvidence({
      ...options,
      sha: sha.data,
    }).catch(() => null);
    if (evidence?.status !== 'exited' && evidence?.status !== 'recovered') continue;
    await retire(run, sha.data, path.join(records, entry.name));
    retired.push(sha.data);
  }
  await retireRecoveryEvidence(run, keep, records);
  if (retired.length > 0)
    operatorLine(
      `→ retired the database maintenance record${retired.length === 1 ? '' : 's'} of removed release${retired.length === 1 ? '' : 's'} ${retired.map((sha) => sha.slice(0, 12)).join(', ')}: ${retired.length === 1 ? 'its' : 'their'} maintenance ended`,
    );
  return retired;
}
