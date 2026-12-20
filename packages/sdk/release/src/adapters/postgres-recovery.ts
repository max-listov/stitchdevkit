import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { CodedError } from '../../../src/coded-error.ts';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import type { DatabaseBackupEvidence } from '../contract/database-adapters.ts';
import type { DatabaseMaintenanceRecoveryValidation } from '../deployment/database-maintenance-recovery-contract.ts';
import { classifyPsqlDropDatabaseStderr } from '../foreign-text/psql.ts';
import {
  authenticatePostgresBackup,
  dumpTimeout,
  type PostgresBackupDeclaration,
} from './postgres-backup.ts';
import {
  type PostgresClient,
  type PostgresMaintenanceContext,
  quoteIdentifier,
  quoteLiteral,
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
   * Template database copied for the scratch restore (`CREATE DATABASE ... TEMPLATE <name>`).
   * Defaults to `template0`. Databases carrying untrusted extensions under a non-superuser role
   * declare a prepared `IS_TEMPLATE` database that already has those extensions installed.
   */
  scratchTemplate?: string;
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

export interface ScratchDropRetryOptions {
  /** Total wall-clock budget for retrying transient scratch-database drop refusals. */
  deadlineMs?: number;
  /** Delay after the first transient refusal; doubles on each subsequent retry. */
  initialDelayMs?: number;
  /** Ceiling for the per-attempt exponential backoff delay. */
  maxDelayMs?: number;
}

const DEFAULT_SCRATCH_TEMPLATE = 'template0';
const SCHEMA_TIMEOUT_MS = 300_000;
const SCHEMA_OUTPUT_BYTES = 256 * 1024 * 1024;
const ADMIN_TIMEOUT_MS = 120_000;
const LIST_TIMEOUT_MS = 120_000;
const LIST_OUTPUT_BYTES = 64 * 1024 * 1024;
const SCRATCH_DROP_DEADLINE_MS = 30_000;
const SCRATCH_DROP_INITIAL_DELAY_MS = 200;
const SCRATCH_DROP_MAX_DELAY_MS = 2_000;
const EXTENSION_COMMENT_TOC_LINE = /^\d+;\s+\d+\s+\d+\s+COMMENT\s+-\s+EXTENSION\s+/;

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
 * Drop the invocation's scratch database without `WITH (FORCE)`.
 *
 * Under a non-superuser `CREATEDB` role, `DROP DATABASE ... WITH (FORCE)` calls PostgreSQL's
 * `TerminateOtherDBBackends`, which fails with `permission denied to terminate process` whenever
 * a transient superuser `autovacuum` worker is connected. Plain `DROP DATABASE` lets PostgreSQL
 * cancel `autovacuum` workers itself; we block new ordinary connections, terminate only own-role
 * lingering client sessions, and retry boundedly on transient busy/termination refusals.
 */
async function dropScratchDatabase(
  admin: (sql: string) => ReturnType<PostgresClient['exec']>,
  name: string,
  retry: ScratchDropRetryOptions = {},
): Promise<{ ok: true } | { ok: false; stderr: string }> {
  const deadlineMs = retry.deadlineMs ?? SCRATCH_DROP_DEADLINE_MS;
  const initialDelayMs = retry.initialDelayMs ?? SCRATCH_DROP_INITIAL_DELAY_MS;
  const maxDelayMs = retry.maxDelayMs ?? SCRATCH_DROP_MAX_DELAY_MS;
  const quotedName = quoteIdentifier(name);
  const literalName = quoteLiteral(name);

  /* Best-effort: prevent new ordinary sessions from attaching; DROP DATABASE IF EXISTS remains authoritative. */
  await admin(`ALTER DATABASE ${quotedName} WITH (ALLOW_CONNECTIONS false)`);

  const terminateOwnClientsSql =
    'SELECT pg_terminate_backend(pid) FROM pg_stat_activity ' +
    `WHERE datname = ${literalName} AND pid <> pg_backend_pid() ` +
    "AND backend_type = 'client backend' " +
    "AND usename IS NOT NULL AND pg_has_role(current_user, usename, 'MEMBER')";

  const deadline = performance.now() + deadlineMs;
  let delayMs = initialDelayMs;
  for (;;) {
    /* Best-effort: release lingering own-role client sessions without signaling superuser workers. */
    await admin(terminateOwnClientsSql);
    const dropped = await admin(`DROP DATABASE IF EXISTS ${quotedName}`);
    if (dropped.exitCode === 0) return { ok: true };
    const remainingMs = deadline - performance.now();
    if (
      classifyPsqlDropDatabaseStderr(dropped.stderr) !== 'transient-busy' ||
      remainingMs <= 0
    ) {
      return { ok: false, stderr: dropped.stderr };
    }
    await sleepAbortable(Math.min(delayMs, remainingMs));
    delayMs = Math.min(delayMs * 2, maxDelayMs);
  }
}

/**
 * A database of this invocation alone, created from `template` (default `template0`) on the same
 * server and dropped afterwards whatever happened. Its name is unpredictable and never the
 * declared database, so the drop can reach nothing else.
 */
async function withScratchDatabase<T>(
  client: PostgresClient,
  sha: string,
  template: string,
  work: (database: string) => Promise<T>,
  dropRetry?: ScratchDropRetryOptions,
): Promise<T> {
  const name = `devkit_recovery_${sha.slice(0, 12)}_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const admin = (sql: string) =>
    client.exec('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
      timeoutMs: ADMIN_TIMEOUT_MS,
    });
  requireSuccess(
    await admin(
      `CREATE DATABASE ${quoteIdentifier(name)} TEMPLATE ${quoteIdentifier(template)}`,
    ),
    'postgres-recovery-restore-failed',
    'The scratch database for the recovery proof could not be created',
  );
  /** A scratch database left behind is said, beside the failure that came first. */
  const drop = async (failure: unknown) => {
    const dropped = await dropScratchDatabase(admin, name, dropRetry);
    if (dropped.ok) return;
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
 * Restore `dump` into `scratch`, omitting only `COMMENT - EXTENSION` TOC entries so a
 * non-superuser role can restore dumps whose extensions were preinstalled by a superuser in
 * `scratchTemplate` without dropping `EXTENSION` entries or user schema comments.
 */
async function restoreDumpIntoScratch(
  client: PostgresClient,
  declaration: PostgresRecoveryDeclaration,
  dump: string,
  scratch: string,
): Promise<void> {
  const listing = await client.exec('pg_restore', ['--list', dump], {
    timeoutMs: LIST_TIMEOUT_MS,
    maxOutputBytes: LIST_OUTPUT_BYTES,
  });
  requireSuccess(
    listing,
    'postgres-recovery-restore-failed',
    'pg_restore could not list the backup before restoring it into the scratch database',
  );
  const lines = listing.stdout.split('\n');
  const hasExtensionComment = lines.some((line) => EXTENSION_COMMENT_TOC_LINE.test(line));
  const restore = (listFile: string | null) =>
    client.exec(
      'pg_restore',
      [
        '--exit-on-error',
        '--no-owner',
        '--no-acl',
        ...(listFile === null ? [] : [`--use-list=${listFile}`]),
        `--jobs=${declaration.restoreJobs ?? 1}`,
        `--dbname=${scratch}`,
        dump,
      ],
      { timeoutMs: dumpTimeout(declaration) },
    );
  const restored = hasExtensionComment
    ? await withRunScratch({ prefix: 'postgres-restore-list' }, async (scratchDir) => {
        const listFile = path.join(scratchDir.root, 'restore.list');
        const filtered = lines
          .filter((line) => !EXTENSION_COMMENT_TOC_LINE.test(line))
          .join('\n');
        await writeFileExactMode(listFile, filtered, { mode: 0o600 });
        return await restore(listFile);
      })
    : await restore(null);
  requireSuccess(
    restored,
    'postgres-recovery-restore-failed',
    'The backup could not be restored into the scratch database',
  );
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
  options?: { dropRetry?: ScratchDropRetryOptions },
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
  const template = declaration.scratchTemplate ?? DEFAULT_SCRATCH_TEMPLATE;
  const expected = await withScratchDatabase(
    client,
    context.sha,
    template,
    async (scratch) => {
      await restoreDumpIntoScratch(client, declaration, dump, scratch);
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
    },
    options?.dropRetry,
  );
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
