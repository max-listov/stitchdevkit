import { rm } from 'node:fs/promises';
import { CodedError } from '../../../src/coded-error.ts';
import { readDirentsOrEmpty } from '../../../src/fs-presence.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type {
  DatabaseBackupRetention,
  DatabaseBackupRetentionReport,
} from '../contract/database-adapters.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import {
  backupFiles,
  backupPaths,
  type PostgresBackupDeclaration,
  readRecord,
} from './postgres-backup.ts';
import type {
  PostgresClient,
  PostgresMaintenanceContext,
} from './postgres-connection.ts';

const RECORD_SUFFIX = '.dump.json';

/** The release SHAs of the backups this adapter published in the directory, by their records. */
async function publishedBackups(directory: string): Promise<string[]> {
  return (await readDirentsOrEmpty(directory))
    .filter((entry) => entry.isFile() && entry.name.endsWith(RECORD_SUFFIX))
    .map((entry) => entry.name.slice(0, -RECORD_SUFFIX.length))
    .filter((sha) => GitShaSchema.safeParse(sha).success)
    .sort();
}

/**
 * Remove one published backup: the dump first, then the record that publishes it, so a removal
 * that stops halfway leaves a record the next pass finds and finishes.
 */
async function removeBackup(directory: string, sha: string): Promise<void> {
  const files = backupFiles(directory, sha);
  await rm(files.dump, { force: true });
  await rm(files.record, { force: true });
}

/**
 * Keep the backups `retention.keep` names and remove every other one this adapter published of
 * this database.
 *
 * Only a backup published by its record (`<sha>.dump.json`) is a candidate, and only when the
 * record names this release and this database. A dump without a record is one a window is still
 * writing, or was interrupted writing, and stays; so does a `.partial` file, a backup of another
 * database that shares the directory, and every name this adapter does not write. A backup that
 * cannot be removed, or whose record cannot be read, is a failure in the report: the pass goes on
 * and never throws for it.
 */
export async function retainPostgresBackups(
  context: PostgresMaintenanceContext,
  declaration: PostgresBackupDeclaration,
  client: () => PostgresClient,
  retention: DatabaseBackupRetention,
): Promise<DatabaseBackupRetentionReport> {
  const keep = new Set(retention.keep.map((sha) => GitShaSchema.parse(sha)));
  if (!keep.has(context.sha))
    throw new CodedError(
      'postgres-backup-retention-invalid',
      `The backup retention does not keep the release it runs for: ${context.sha}`,
    );
  const { directory } = backupPaths(context, declaration);
  const identity = client().identity;
  const report: DatabaseBackupRetentionReport = { removed: [], failures: [] };
  for (const sha of await publishedBackups(directory)) {
    if (keep.has(sha)) continue;
    try {
      const record = await readRecord(backupFiles(directory, sha).record);
      if (!record) continue;
      if (record.sha !== sha)
        throw new CodedError(
          'postgres-backup-record-invalid',
          `The backup record of ${sha} names release ${record.sha}`,
        );
      if (record.databaseIdentity !== identity) continue;
      await removeBackup(directory, sha);
      report.removed.push(sha);
    } catch (error) {
      report.failures.push({ sha, reason: describeFailure(error) });
    }
  }
  return report;
}
