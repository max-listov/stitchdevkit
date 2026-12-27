import { rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { CodedError } from '../../../src/coded-error.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { FileDigestSizeMismatch, fileSha256 } from '../../../src/file-sha256.ts';
import { orNullWhenAbsent, readTextOrNull } from '../../../src/fs-presence.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import type { DatabaseBackupEvidence } from '../contract/database-adapters.ts';
import {
  type PostgresClient,
  type PostgresMaintenanceContext,
  requireSuccess,
} from './postgres-connection.ts';

/** Where the backups of one release live, and what a readable backup must hold. */
export interface PostgresBackupDeclaration {
  /**
   * Absolute directory of the dumps; the project names it, usually under its state root. Absent
   * only for a project that keeps its own backups and uses `retainedDump` for the recovery proof.
   */
  backupDirectory?(context: PostgresMaintenanceContext): string;
  /** `schema.table` whose rows the dump must carry (`TABLE DATA` in its table of contents). */
  requiredTableData?: readonly string[];
  /** Bound of one `pg_dump` or `pg_restore` of the whole database; one hour when absent. */
  dumpTimeoutMs?: number;
}

const DEFAULT_DUMP_TIMEOUT_MS = 60 * 60_000;
const LIST_TIMEOUT_MS = 120_000;
const LIST_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Written beside the dump once the dump is complete: its presence publishes the backup. */
const BackupRecordSchema = z.strictObject({
  schema: z.literal('postgres-maintenance-backup/v1'),
  sha: GitShaSchema,
  bytes: z.number().int().positive(),
  sha256: Sha256HexSchema,
  databaseIdentity: Sha256HexSchema,
});
type BackupRecord = z.infer<typeof BackupRecordSchema>;

export function dumpTimeout(declaration: PostgresBackupDeclaration): number {
  return declaration.dumpTimeoutMs ?? DEFAULT_DUMP_TIMEOUT_MS;
}

/** The files of one release's backup in the backup directory: the only names this adapter writes. */
export function backupFiles(directory: string, sha: string) {
  const dump = path.join(directory, `${GitShaSchema.parse(sha)}.dump`);
  return { dump, partial: `${dump}.partial`, record: `${dump}.json` };
}

export function backupPaths(
  context: PostgresMaintenanceContext,
  declaration: PostgresBackupDeclaration,
) {
  if (!declaration.backupDirectory)
    throw new CodedError(
      'postgres-declaration-invalid',
      "This PostgreSQL maintenance declares no backupDirectory: its backups are the project's own",
    );
  const directory = declaration.backupDirectory(context);
  if (!path.isAbsolute(directory))
    throw new CodedError(
      'postgres-declaration-invalid',
      'PostgreSQL backup directory must be absolute',
    );
  return { directory, ...backupFiles(directory, context.sha) };
}

export async function readRecord(file: string): Promise<BackupRecord | null> {
  const text = await readTextOrNull(file);
  if (text === null) return null;
  try {
    return BackupRecordSchema.parse(JSON.parse(text));
  } catch (cause) {
    throw new CodedError(
      'postgres-backup-record-invalid',
      `The backup record is not one this adapter writes: ${file}`,
      { cause },
    );
  }
}

/** The dump still holds exactly the bytes its record names. */
async function assertDumpBytes(dump: string, record: BackupRecord) {
  const changed = (cause?: unknown) =>
    new CodedError(
      'postgres-backup-digest-mismatch',
      `The backup bytes differ from its record: ${dump}`,
      { cause },
    );
  let digest: string | null;
  try {
    digest = await orNullWhenAbsent(() =>
      fileSha256(dump, { expectedBytes: record.bytes }),
    );
  } catch (error) {
    if (error instanceof FileDigestSizeMismatch) throw changed(error);
    throw error;
  }
  if (digest === null)
    throw new CodedError(
      'postgres-backup-missing',
      `The backup named by its record is gone: ${dump}`,
    );
  if (digest !== record.sha256) throw changed();
}

function assertSameDatabase(record: BackupRecord, client: PostgresClient) {
  if (record.databaseIdentity !== client.identity)
    throw new CodedError(
      'postgres-backup-database-changed',
      'The backup was taken of another database than the one the release now reaches',
    );
}

/**
 * A custom-format `pg_dump` of the declared database, named by the release SHA.
 *
 * Idempotent by SHA: once its record is published, a retry returns the same evidence and takes no
 * second dump. The dump is written under a partial name created private, renamed into place, and
 * only then published by its record, so an interrupted dump is never mistaken for a backup.
 * A backup kept from a window that later gave the database back to its writers misses what they
 * wrote; the project discards it when it recovers before mutation (`discardPostgresBackup`).
 */
export async function takePostgresBackup(
  context: PostgresMaintenanceContext,
  declaration: PostgresBackupDeclaration,
  client: PostgresClient,
): Promise<DatabaseBackupEvidence> {
  const paths = backupPaths(context, declaration);
  const existing = await readRecord(paths.record);
  if (existing) {
    assertSameDatabase(existing, client);
    await assertDumpBytes(paths.dump, existing);
    return { id: existing.sha, digest: existing.sha256 };
  }
  await mkdirExactMode(paths.directory, { mode: 0o700, recursive: true });
  await rm(paths.partial, { force: true });
  await rm(paths.dump, { force: true });
  // pg_dump truncates an existing file and keeps its mode: the dump is private from its first byte.
  await writeFileExactMode(paths.partial, '', { mode: 0o600, flag: 'wx' });
  const dumped = await client.exec(
    'pg_dump',
    ['--format=custom', `--file=${paths.partial}`],
    { timeoutMs: dumpTimeout(declaration) },
  );
  try {
    requireSuccess(dumped, 'postgres-backup-dump-failed', 'pg_dump did not finish');
    if ((await stat(paths.partial)).size === 0)
      throw new CodedError('postgres-backup-empty', 'pg_dump wrote an empty file');
  } catch (error) {
    await rm(paths.partial, { force: true });
    throw error;
  }
  await rename(paths.partial, paths.dump);
  const record: BackupRecord = {
    schema: 'postgres-maintenance-backup/v1',
    sha: context.sha,
    bytes: (await stat(paths.dump)).size,
    sha256: await fileSha256(paths.dump),
    databaseIdentity: client.identity,
  };
  await writeFileAtomic(paths.record, `${JSON.stringify(record)}\n`, {
    mode: 0o600,
    durability: 'directory',
  });
  return { id: record.sha, digest: record.sha256 };
}

/** Forget this release's backup: the project calls it when writers ran again before any SQL. */
export async function discardPostgresBackup(
  context: PostgresMaintenanceContext,
  declaration: PostgresBackupDeclaration,
): Promise<void> {
  const paths = backupPaths(context, declaration);
  await rm(paths.record, { force: true });
  await rm(paths.dump, { force: true });
  await rm(paths.partial, { force: true });
}

/**
 * The retained backup is this release's, of this database, with the bytes the evidence names.
 * Reads no database: it holds with the writers running, after the window closed.
 */
export async function authenticatePostgresBackup(
  context: PostgresMaintenanceContext,
  declaration: PostgresBackupDeclaration,
  client: PostgresClient,
  evidence: DatabaseBackupEvidence,
): Promise<string> {
  if (evidence.id !== context.sha)
    throw new CodedError(
      'postgres-backup-foreign-release',
      `The backup evidence names release ${evidence.id}, not ${context.sha}`,
    );
  const paths = backupPaths(context, declaration);
  const record = await readRecord(paths.record);
  if (!record)
    throw new CodedError(
      'postgres-backup-missing',
      `This release has no published backup: ${paths.record}`,
    );
  if (record.sha !== context.sha || record.sha256 !== evidence.digest)
    throw new CodedError(
      'postgres-backup-evidence-mismatch',
      'The backup evidence names other bytes than the published backup',
    );
  assertSameDatabase(record, client);
  await assertDumpBytes(paths.dump, record);
  return paths.dump;
}

/** `pg_restore --list` reads the whole table of contents; a dump that lists nothing is no backup. */
export async function assertPostgresBackupReadable(
  dump: string,
  declaration: PostgresBackupDeclaration,
  client: PostgresClient,
): Promise<void> {
  const listing = await client.exec('pg_restore', ['--list', dump], {
    timeoutMs: LIST_TIMEOUT_MS,
    maxOutputBytes: LIST_OUTPUT_BYTES,
  });
  requireSuccess(
    listing,
    'postgres-backup-unreadable',
    'pg_restore cannot read the backup',
  );
  const entries = listing.stdout
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith(';'));
  if (entries.length === 0)
    throw new CodedError(
      'postgres-backup-empty',
      'The backup table of contents lists no entry',
    );
  // An entry reads `<id>; <catalog> <oid> TABLE DATA <schema> <table> <owner>`.
  const tableData = new Set(
    entries.map((entry) => entry.split(' ').slice(3, 7).join(' ')),
  );
  const missing = (declaration.requiredTableData ?? []).filter(
    (table) => !tableData.has(`TABLE DATA ${table.replace('.', ' ')}`),
  );
  if (missing.length > 0)
    throw new CodedError(
      'postgres-backup-table-data-missing',
      `The backup does not carry the rows of ${missing.join(', ')}`,
    );
}
