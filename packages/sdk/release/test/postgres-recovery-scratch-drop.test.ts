import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CodedError } from '../../src/coded-error.ts';
import { postgresClient } from '../src/adapters/postgres-connection.ts';
import {
  type PostgresRecoveryDeclaration,
  type ScratchDropRetryOptions,
  verifyPostgresRecovery,
} from '../src/adapters/postgres-recovery.ts';
import {
  dumpTarget,
  LISTING,
  PENDING,
  SHA,
  setupPostgresMaintenance,
  standIn,
} from './postgres-stand-in.ts';

const MIGRATION_SQL =
  "ALTER TABLE accounts ADD COLUMN status text NOT NULL DEFAULT 'active';";
const MIGRATION_CHECKSUM = createHash('sha256').update(MIGRATION_SQL).digest('hex');
const FAST_RETRY: ScratchDropRetryOptions = {
  deadlineMs: 250,
  initialDelayMs: 5,
  maxDelayMs: 10,
};

async function recoveryFixture(options: {
  onDrop: (attempt: number, sql: string) => { exitCode?: number; stderr?: string };
  failMigration?: boolean;
}) {
  let dropAttempt = 0;
  let scratchName = '';
  const db = standIn(async (call) => {
    if (call.program === 'pg_dump') {
      const file = dumpTarget(call);
      if (file) {
        await writeFile(file, 'PGDMP');
        return {};
      }
      return { stdout: 'CREATE TABLE public.accounts (id integer);\n' };
    }
    if (call.program === 'pg_restore') {
      return call.args.includes('--list') ? { stdout: LISTING } : {};
    }
    if (call.program === 'psql') {
      if (call.stdin.includes('to_regclass')) return { stdout: 'true\n' };
      if (call.stdin.includes('json_agg(json_build_object')) {
        return {
          stdout: `${JSON.stringify([
            {
              name: PENDING,
              checksum: MIGRATION_CHECKSUM,
              finished: true,
              rolledBack: false,
            },
          ])}\n`,
        };
      }
      const cIndex = call.args.indexOf('-c');
      const sql = cIndex === -1 ? '' : (call.args[cIndex + 1] ?? '');
      const created = /^CREATE DATABASE "([^"]+)" TEMPLATE /.exec(sql);
      if (created?.[1]) {
        scratchName = created[1];
        return {};
      }
      if (sql.startsWith('ALTER DATABASE ') || sql.includes('pg_terminate_backend')) {
        return {};
      }
      if (sql.startsWith('DROP DATABASE IF EXISTS ')) {
        dropAttempt += 1;
        return options.onDrop(dropAttempt, sql);
      }
      if (sql === MIGRATION_SQL) {
        return options.failMigration
          ? { exitCode: 1, stderr: 'ERROR:  migration syntax error' }
          : {};
      }
    }
    return {
      exitCode: 2,
      stderr: `unexpected call: ${call.program} ${call.args.join(' ')}`,
    };
  });

  const { maintenance, context } = await setupPostgresMaintenance(db.run);
  const migrationDir = path.join(context.releaseRoot, 'db/migrations', PENDING);
  await mkdir(migrationDir, { recursive: true });
  await writeFile(path.join(migrationDir, 'migration.sql'), MIGRATION_SQL);
  const evidence = await maintenance.backup(context);
  const declaration: PostgresRecoveryDeclaration & {
    connectionVariable: string;
    run: typeof db.run;
  } = {
    connectionVariable: 'DATABASE_URL',
    backupDirectory: (ctx) => path.join(ctx.stateRoot, 'backups'),
    prismaMigrations: { directory: 'db/migrations' },
    run: db.run,
  };
  const client = postgresClient(context, declaration);
  const runRecovery = (dropRetry: ScratchDropRetryOptions = FAST_RETRY) =>
    verifyPostgresRecovery(context, evidence, declaration, client, { dropRetry });
  return {
    db,
    runRecovery,
    getDropAttempts: () => dropAttempt,
    getScratchName: () => scratchName,
  };
}

describe('scratch database cleanup in postgres recovery', () => {
  test('retries transient autovacuum permission-denied and busy refusals without WITH (FORCE) and drops cleanly', async () => {
    const permDenied = await recoveryFixture({
      onDrop: (attempt) =>
        attempt < 3
          ? {
              exitCode: 1,
              stderr:
                'ERROR:  permission denied to terminate process\nDETAIL:  Only roles with privileges of the role whose process is being terminated or with privileges of the "pg_signal_backend" role may terminate this process.',
            }
          : {},
    });
    const proof1 = await permDenied.runRecovery();
    expect(proof1.appliedMigrations).toEqual([PENDING]);
    expect(proof1.schemaDigest).toBe(proof1.expectedSchemaDigest);
    expect(permDenied.getDropAttempts()).toBe(3);

    const psqlCommands = permDenied.db.calls
      .filter((call) => call.program === 'psql' && call.args.includes('-c'))
      .map((call) => call.args[call.args.indexOf('-c') + 1] ?? '');
    const scratch = permDenied.getScratchName();
    expect(scratch).toStartWith(`devkit_recovery_${SHA.slice(0, 12)}_`);
    expect(psqlCommands).toContain(
      `ALTER DATABASE "${scratch}" WITH (ALLOW_CONNECTIONS false)`,
    );
    expect(
      psqlCommands.some(
        (sql) =>
          sql.includes('pg_terminate_backend(pid)') &&
          sql.includes(`datname = '${scratch}'`) &&
          sql.includes("backend_type = 'client backend'") &&
          sql.includes("pg_has_role(current_user, usename, 'MEMBER')"),
      ),
    ).toBe(true);
    const dropCommands = psqlCommands.filter((sql) =>
      sql.startsWith('DROP DATABASE IF EXISTS '),
    );
    expect(dropCommands).toEqual([
      `DROP DATABASE IF EXISTS "${scratch}"`,
      `DROP DATABASE IF EXISTS "${scratch}"`,
      `DROP DATABASE IF EXISTS "${scratch}"`,
    ]);
    expect(dropCommands.some((sql) => sql.includes('FORCE'))).toBe(false);

    // Also recovers when PostgreSQL reports SQLSTATE 55006 / active sessions on the first attempt.
    const busy = await recoveryFixture({
      onDrop: (attempt) =>
        attempt === 1
          ? {
              exitCode: 1,
              stderr: `ERROR:  database "${busy.getScratchName()}" is being accessed by other users\nDETAIL:  There is 1 other session using the database.`,
            }
          : {},
    });
    const proof2 = await busy.runRecovery();
    expect(proof2.schemaDigest).toBe(proof2.expectedSchemaDigest);
    expect(busy.getDropAttempts()).toBe(2);
  });

  test('fails with postgres-recovery-scratch-left on persistent transient refusal or immediate non-retryable refusal', async () => {
    const persistent = await recoveryFixture({
      onDrop: () => ({
        exitCode: 1,
        stderr: 'ERROR:  permission denied to terminate process',
      }),
    });
    const persistentFailure = await persistent.runRecovery().then(
      () => null,
      (error: unknown) => error,
    );
    expect(persistentFailure).toBeInstanceOf(CodedError);
    expect(persistentFailure).toMatchObject({ code: 'postgres-recovery-scratch-left' });
    expect(String(persistentFailure)).toContain('permission denied to terminate process');
    expect(persistent.getDropAttempts()).toBeGreaterThanOrEqual(2);

    const nonRetryable = await recoveryFixture({
      onDrop: () => ({
        exitCode: 1,
        stderr: 'ERROR:  must be owner of database devkit_recovery_x',
      }),
    });
    const nonRetryableFailure = await nonRetryable.runRecovery().then(
      () => null,
      (error: unknown) => error,
    );
    expect(nonRetryableFailure).toBeInstanceOf(CodedError);
    expect(nonRetryableFailure).toMatchObject({ code: 'postgres-recovery-scratch-left' });
    expect(String(nonRetryableFailure)).toContain('must be owner of database');
    // Permanent permission refusal must fail immediately without spending the retry window.
    expect(nonRetryable.getDropAttempts()).toBe(1);
  });

  test('preserves AggregateError with root cause when work fails and cleanup fails, and surfaces only work error when retry cleanup succeeds', async () => {
    const recoveredCleanup = await recoveryFixture({
      failMigration: true,
      onDrop: (attempt) =>
        attempt === 1
          ? { exitCode: 1, stderr: 'ERROR:  permission denied to terminate process' }
          : {},
    });
    const onlyWorkError = await recoveredCleanup.runRecovery().then(
      () => null,
      (error: unknown) => error,
    );
    expect(onlyWorkError).toBeInstanceOf(CodedError);
    expect(onlyWorkError).toMatchObject({
      code: 'postgres-recovery-expected-schema-failed',
    });
    expect(recoveredCleanup.getDropAttempts()).toBe(2);

    const bothFailed = await recoveryFixture({
      failMigration: true,
      onDrop: () => ({
        exitCode: 1,
        stderr: 'ERROR:  database "x" is being accessed by other users',
      }),
    });
    const aggregate = await bothFailed.runRecovery().then(
      () => null,
      (error: unknown) => error,
    );
    expect(aggregate).toBeInstanceOf(AggregateError);
    if (aggregate instanceof AggregateError) {
      expect(aggregate.errors).toHaveLength(2);
      expect(aggregate.errors[0]).toMatchObject({
        code: 'postgres-recovery-expected-schema-failed',
      });
      expect(aggregate.errors[1]).toMatchObject({
        code: 'postgres-recovery-scratch-left',
      });
      expect(aggregate.cause).toBe(aggregate.errors[0]);
      expect(String(aggregate.errors[1])).toContain('is being accessed by other users');
    }
  });
});
