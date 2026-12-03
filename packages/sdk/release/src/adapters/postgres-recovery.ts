import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { CodedError } from '../../../src/coded-error.ts';
import type { DatabaseBackupEvidence } from '../contract/database-adapters.ts';
import type { DatabaseMaintenanceRecoveryValidation } from '../deployment/database-maintenance-recovery-contract.ts';
import {
  authenticatePostgresBackup,
  dumpTimeout,
  type PostgresBackupDeclaration,
} from './postgres-backup.ts';
import {
  type PostgresClient,
  type PostgresMaintenanceContext,
  quoteIdentifier,
  requireSuccess,
} from './postgres-connection.ts';
import {
  assertPrismaMigrationsApplied,
  PRISMA_LEDGER_TABLE,
  type PrismaMigrationsDeclaration,
  readPrismaMigrationSources,
} from './postgres-prisma-ledger.ts';

export interface PostgresRecoveryDeclaration extends PostgresBackupDeclaration {
  prismaMigrations: PrismaMigrationsDeclaration;
  /** Parallel jobs of the scratch restore (`pg_restore --jobs`); one when absent. */
  restoreJobs?: number;
  /**
   * For a project that keeps its own backup format: the absolute path of the plain custom-format
   * dump its evidence stands for, after the project authenticated it. Absent, the backup this
   * adapter took is authenticated by its record.
   */
  retainedDump?(
    context: PostgresMaintenanceContext,
    backup: DatabaseBackupEvidence,
  ): Promise<string>;
}

const SCHEMA_TIMEOUT_MS = 300_000;
const SCHEMA_OUTPUT_BYTES = 256 * 1024 * 1024;
const ADMIN_TIMEOUT_MS = 120_000;

/**
 * The digest of a database's schema as `pg_dump --schema-only` writes it without owners, grants
 * and tablespaces, the migration ledger left out. Comments, blank lines and the per-run
 * `\restrict` key lines are dropped, so the same schema gives the same digest on every run and in
 * every database it was restored into.
 */
async function schemaDigest(client: PostgresClient, database: string): Promise<string> {
  const dump = await client.exec(
    'pg_dump',
    [
      '--schema-only',
      '--no-owner',
      '--no-acl',
      '--no-tablespaces',
      `--exclude-table=${PRISMA_LEDGER_TABLE}`,
    ],
    { database, timeoutMs: SCHEMA_TIMEOUT_MS, maxOutputBytes: SCHEMA_OUTPUT_BYTES },
  );
  requireSuccess(
    dump,
    'postgres-recovery-schema-unreadable',
    'pg_dump --schema-only failed',
  );
  const lines = dump.stdout
    .split('\n')
    .filter(
      (line) =>
        line.trim() !== '' &&
        !line.startsWith('--') &&
        !line.startsWith('\\restrict ') &&
        !line.startsWith('\\unrestrict '),
    );
  return sha256Hex(lines.join('\n'));
}

/**
 * A database of this invocation alone, created empty from `template0` on the same server and
 * dropped afterwards whatever happened. Its name is unpredictable and never the declared
 * database, so the drop can reach nothing else.
 */
async function withScratchDatabase<T>(
  client: PostgresClient,
  sha: string,
  work: (database: string) => Promise<T>,
): Promise<T> {
  const name = `devkit_recovery_${sha.slice(0, 12)}_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const admin = (sql: string) =>
    client.exec('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
      timeoutMs: ADMIN_TIMEOUT_MS,
    });
  requireSuccess(
    await admin(`CREATE DATABASE ${quoteIdentifier(name)} TEMPLATE template0`),
    'postgres-recovery-restore-failed',
    'The scratch database for the recovery proof could not be created',
  );
  /** A scratch database left behind is said, beside the failure that came first. */
  const drop = async (failure: unknown) => {
    const dropped = await admin(
      `DROP DATABASE IF EXISTS ${quoteIdentifier(name)} WITH (FORCE)`,
    );
    if (dropped.exitCode === 0) return;
    const cleanup = new CodedError(
      'postgres-recovery-scratch-left',
      `The scratch database ${name} was not dropped: ${dropped.stderr.slice(-2000)}`,
    );
    throw failure === null
      ? cleanup
      : new AggregateError([failure, cleanup], cleanup.message, { cause: failure });
  };
  let result: T;
  try {
    result = await work(name);
  } catch (error) {
    await drop(error);
    throw error;
  }
  await drop(null);
  return result;
}

/**
 * The read-only proof after the window's SQL: the retained backup is authentic, the ledger holds
 * every sealed migration exactly once with the release tree's bytes, and the live schema is the
 * one those migrations make of the backup. The backup is restored into a scratch database and the
 * migration files are applied there, each as one `psql -c` message, as Prisma sends one file; the
 * declared database receives only reads and `pg_dump`. Its schema is read again at the end, so a
 * change during the proof refuses it.
 */
export async function verifyPostgresRecovery(
  context: PostgresMaintenanceContext,
  backup: DatabaseBackupEvidence,
  declaration: PostgresRecoveryDeclaration,
  client: PostgresClient,
): Promise<DatabaseMaintenanceRecoveryValidation> {
  const dump = declaration.retainedDump
    ? await declaration.retainedDump(context, backup)
    : await authenticatePostgresBackup(context, declaration, client, backup);
  if (!path.isAbsolute(dump))
    throw new CodedError(
      'postgres-declaration-invalid',
      'The retained dump of a recovery proof is an absolute path',
    );
  if (context.pendingMigrations.length === 0)
    throw new CodedError(
      'postgres-recovery-migration-set-empty',
      'A recovery proof needs the sealed migrations of the window',
    );
  const sources = await readPrismaMigrationSources(
    context.releaseRoot,
    declaration.prismaMigrations,
    context.pendingMigrations,
  );
  const appliedMigrations = await assertPrismaMigrationsApplied(client, sources);
  const actual = await schemaDigest(client, client.database);
  const expected = await withScratchDatabase(client, context.sha, async (scratch) => {
    requireSuccess(
      await client.exec(
        'pg_restore',
        [
          '--exit-on-error',
          '--no-owner',
          '--no-acl',
          `--jobs=${declaration.restoreJobs ?? 1}`,
          `--dbname=${scratch}`,
          dump,
        ],
        { timeoutMs: dumpTimeout(declaration) },
      ),
      'postgres-recovery-restore-failed',
      'The backup could not be restored into the scratch database',
    );
    for (const [name, sql] of sources)
      requireSuccess(
        await client.exec(
          'psql',
          ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', new TextDecoder().decode(sql)],
          { database: scratch, timeoutMs: dumpTimeout(declaration) },
        ),
        'postgres-recovery-expected-schema-failed',
        `Migration ${name} did not apply to the restored backup`,
      );
    return schemaDigest(client, scratch);
  });
  if (actual !== expected || (await schemaDigest(client, client.database)) !== actual)
    throw new CodedError(
      'postgres-recovery-schema-mismatch',
      'The live schema is not the one the sealed migrations make of the backup',
    );
  return {
    backup: { id: backup.id, digest: backup.digest },
    appliedMigrations,
    schemaDigest: actual,
    expectedSchemaDigest: expected,
  };
}
