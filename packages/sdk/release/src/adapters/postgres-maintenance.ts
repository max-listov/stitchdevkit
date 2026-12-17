import { CodedError } from '../../../src/coded-error.ts';
import type {
  DatabaseBackupEvidence,
  DatabaseBackupRetention,
  DatabaseBackupRetentionReport,
} from '../contract/database-adapters.ts';
import type { DatabaseMaintenanceRecoveryValidation } from '../deployment/database-maintenance-recovery-contract.ts';
import {
  assertPostgresBackupReadable,
  authenticatePostgresBackup,
  discardPostgresBackup,
  takePostgresBackup,
} from './postgres-backup.ts';
import { retainPostgresBackups } from './postgres-backup-retention.ts';
import {
  assertConnectionDeclaration,
  type PostgresConnectionDeclaration,
  type PostgresMaintenanceContext,
  postgresClient,
} from './postgres-connection.ts';
import {
  assertPostgresPreconditions,
  type PostgresMigrationPrecondition,
  type PostgresPreconditionResult,
  readPostgresPreconditions,
} from './postgres-preconditions.ts';
import { assertPrismaMigrationsDeclaration } from './postgres-prisma-ledger.ts';
import {
  type PostgresRecoveryDeclaration,
  verifyPostgresRecovery,
} from './postgres-recovery.ts';

type Writers = 'running' | 'stopped';

/** Everything the PostgreSQL parts of a maintenance window need to know of one project. */
export interface PostgresMaintenanceDeclaration
  extends PostgresConnectionDeclaration,
    PostgresRecoveryDeclaration {}

/**
 * The database half of `ReleaseDatabaseMaintenanceCapability` for PostgreSQL with Prisma
 * migrations. `backup`, `verifyBackup` and `verifyRecovery` fit the capability's own methods; the
 * project keeps its maintenance surface and its process supervisor and composes the rest.
 */
export interface PostgresMaintenance {
  /** Idempotent by release SHA: a retry returns the same evidence and takes no second dump. */
  backup(context: PostgresMaintenanceContext): Promise<DatabaseBackupEvidence>;
  /** Authenticates the dump against its evidence and reads its whole table of contents. */
  verifyBackup(
    context: PostgresMaintenanceContext,
    backup: DatabaseBackupEvidence,
  ): Promise<void>;
  /** The read-only proof after the window's SQL, through a scratch restore of the backup. */
  verifyRecovery(
    context: PostgresMaintenanceContext,
    backup: DatabaseBackupEvidence,
  ): Promise<DatabaseMaintenanceRecoveryValidation>;
  /** Drop this release's backup once its writers ran again before any SQL: it is no one's backup. */
  discardBackup(context: PostgresMaintenanceContext): Promise<void>;
  /**
   * Remove the published backups of this database that `retention.keep` does not name; the
   * capability's own `retainBackups`, which the release calls once a window's release is verified.
   */
  retainBackups(
    context: PostgresMaintenanceContext,
    retention: DatabaseBackupRetention,
  ): Promise<DatabaseBackupRetentionReport>;
  /** A read-only query of the declared database whose answer is one JSON value. */
  query(context: PostgresMaintenanceContext, sql: string): Promise<unknown>;
  /** Every applicable precondition's answer, refusing nothing. */
  readPreconditions(
    context: PostgresMaintenanceContext,
    predicates: readonly PostgresMigrationPrecondition[],
    writers: Writers,
  ): Promise<PostgresPreconditionResult[]>;
  /** Throws `postgres-migration-preconditions-refused` when one refuses; answers them otherwise. */
  assertPreconditions(
    context: PostgresMaintenanceContext,
    predicates: readonly PostgresMigrationPrecondition[],
    writers: Writers,
  ): Promise<PostgresPreconditionResult[]>;
}

function assertDeclaration(declaration: PostgresMaintenanceDeclaration) {
  assertConnectionDeclaration(declaration);
  assertPrismaMigrationsDeclaration(declaration.prismaMigrations);
  if (!declaration.backupDirectory && !declaration.retainedDump)
    throw new CodedError(
      'postgres-declaration-invalid',
      'PostgreSQL maintenance needs a backupDirectory, or a retainedDump for its own backups',
    );
  const jobs = declaration.restoreJobs;
  const timeout = declaration.dumpTimeoutMs;
  const template = declaration.scratchTemplate;
  if (
    (jobs !== undefined && (!Number.isSafeInteger(jobs) || jobs < 1 || jobs > 64)) ||
    (timeout !== undefined &&
      (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 86_400_000)) ||
    (template !== undefined &&
      (template.trim() === '' ||
        template.trim() !== template ||
        template.includes('\0'))) ||
    declaration.requiredTableData?.some((table) => !/^[^.\s]+\.[^.\s]+$/.test(table))
  )
    throw new CodedError(
      'postgres-declaration-invalid',
      'PostgreSQL maintenance: restoreJobs is 1 to 64, dumpTimeoutMs a bound up to a day, scratchTemplate a non-empty database name, requiredTableData `schema.table`',
    );
}

/**
 * One default PostgreSQL implementation of the database parts of a maintenance window: the
 * SHA-named custom-format dump, its authentication and `pg_restore --list`, the read-only recovery
 * proof through a scratch restore, and the executor of the project's migration preconditions.
 */
export function createPostgresMaintenance(
  declaration: PostgresMaintenanceDeclaration,
): PostgresMaintenance {
  assertDeclaration(declaration);
  // Each method connects inside its promise, so a refused connection is a rejection, not a throw.
  const client = (context: PostgresMaintenanceContext) =>
    postgresClient(context, declaration);
  return {
    backup: async (context) => takePostgresBackup(context, declaration, client(context)),
    async verifyBackup(context, backup) {
      const connected = client(context);
      const dump = await authenticatePostgresBackup(
        context,
        declaration,
        connected,
        backup,
      );
      await assertPostgresBackupReadable(dump, declaration, connected);
    },
    verifyRecovery: async (context, backup) =>
      verifyPostgresRecovery(context, backup, declaration, client(context)),
    discardBackup: async (context) => discardPostgresBackup(context, declaration),
    retainBackups: async (context, retention) =>
      retainPostgresBackups(context, declaration, () => client(context), retention),
    query: async (context, sql) => client(context).queryJson(sql),
    async readPreconditions(context, predicates, writers) {
      return (
        await readPostgresPreconditions(context, client(context), predicates, writers)
      ).results;
    },
    assertPreconditions: async (context, predicates, writers) =>
      assertPostgresPreconditions(context, client(context), predicates, writers),
  };
}
