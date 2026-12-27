import path from 'node:path';
import { readDirentsOrEmpty } from '../../../src/fs-presence.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type { PrivateRuntimeEnvironment } from '../contract/environment.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import {
  type DatabaseBackupRetentionEvidence,
  DatabaseBackupRetentionEvidenceSchema,
} from './database-evidence-schema.ts';
import {
  contextFor,
  maintenancePath,
  readDatabaseMaintenanceEvidence,
  updateDatabaseMaintenanceEvidence,
} from './database-maintenance-state.ts';
import { createReleaseLayout } from './layout.ts';
import { readReleaseMetadata } from './metadata.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { recordEngineEvidence } from './stage-log.ts';

/**
 * The releases whose maintenance backups a rollback can still use once `options.sha` is verified,
 * and those whose window is not closed.
 *
 * A window's backup holds the database as it was before that release's SQL, which is the database
 * its production predecessor ran with: restoring it is what rolling that release back needs. The
 * release that just activated is the one a rollback leaves, and its predecessor — `previousSha` of
 * its metadata, the release that served when it was prepared — is where the automatic rollback
 * (`activation-recovery.ts`) and `devkit rollback` without a SHA (`previousRollbackSha`,
 * `cli/releases.ts`) go; the predecessor's own backup is what one rollback further needs. A window
 * whose record is not `exited` or `recovered` — open, left for an operator, or unreadable — keeps its
 * backup, because its release may still need it.
 */
export async function backupRetentionShas(options: ReleaseOptions): Promise<string[]> {
  const keep = new Set([options.sha]);
  const { previousSha } = await readReleaseMetadata(createReleaseLayout(options));
  if (previousSha) keep.add(previousSha);
  for (const entry of await readDirentsOrEmpty(path.dirname(maintenancePath(options)))) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const sha = GitShaSchema.safeParse(entry.name.slice(0, -5));
    if (!sha.success || keep.has(sha.data)) continue;
    // tolerates: a record whose status cannot be read is not proven closed, so its backup stays.
    const evidence = await readDatabaseMaintenanceEvidence({
      ...options,
      sha: sha.data,
    }).catch(() => null);
    if (evidence?.status !== 'exited' && evidence?.status !== 'recovered')
      keep.add(sha.data);
  }
  return [...keep].sort();
}

function short(shas: readonly string[]): string {
  return shas.map((sha) => sha.slice(0, 12)).join(', ');
}

/** Says what the pass did: a removal, and every backup that stayed against the rule. */
function announce(retention: DatabaseBackupRetentionEvidence): void {
  if (retention.removed.length > 0)
    recordEngineEvidence(
      `→ removed the database backup${retention.removed.length === 1 ? '' : 's'} of ${short(retention.removed)}: no rollback reaches ${retention.removed.length === 1 ? 'it' : 'them'} (kept ${short(retention.kept)})`,
    );
  for (const failure of retention.failures)
    recordEngineEvidence(
      `⚠ database backup retention: ${failure.sha ? `the backup of ${failure.sha.slice(0, 12)} stays` : 'no backup was removed'}: ${failure.reason}`,
    );
}

/**
 * Give back the disk of backups no rollback can use, once a release whose maintenance window exited
 * is verified. Runs only for a capability that declares `retainBackups`.
 *
 * Nothing here fails the release: the release is already serving and verified, and a backup that
 * stayed costs disk, not correctness. Every failure — of one backup, of the whole pass, or of the
 * record that keeps the result — is a line of the release output, and the result is recorded on the
 * window as `backupRetention`.
 */
export async function retainDatabaseMaintenanceBackups(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
): Promise<void> {
  const maintenance = options.project.database?.maintenance;
  if (!maintenance?.retainBackups) return;
  const evidence = await readDatabaseMaintenanceEvidence(options).catch(
    (error: unknown) => {
      recordEngineEvidence(
        `⚠ database backup retention: no backup was removed: the maintenance window cannot be read: ${describeFailure(error)}`,
      );
      return null;
    },
  );
  if (evidence?.status !== 'exited') return;
  let kept: string[] = [options.sha];
  let retention: DatabaseBackupRetentionEvidence;
  try {
    kept = await backupRetentionShas(options);
    const context = contextFor(options, evidence.pendingMigrations, privateEnvironment);
    const report = await maintenance.retainBackups(context, { keep: kept });
    retention = DatabaseBackupRetentionEvidenceSchema.parse({
      kept,
      removed: report.removed,
      failures: report.failures,
    });
  } catch (error) {
    retention = {
      kept,
      removed: [],
      failures: [{ sha: null, reason: describeFailure(error) }],
    };
  }
  announce(retention);
  try {
    await updateDatabaseMaintenanceEvidence(options, {
      ...evidence,
      backupRetention: retention,
    });
  } catch (error) {
    recordEngineEvidence(
      `⚠ database backup retention could not be recorded on the maintenance window: ${describeFailure(error)}`,
    );
  }
}
