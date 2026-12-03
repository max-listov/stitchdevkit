import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { PostgresMigrationPrecondition } from '../src/adapters/index.ts';
import {
  codeOf,
  dumpTarget,
  PENDING,
  SHA,
  setupPostgresMaintenance,
  standIn,
} from './postgres-stand-in.ts';

describe('the migration preconditions', () => {
  const pending = PENDING;
  const orphans: PostgresMigrationPrecondition = {
    id: 'orphans',
    migration: pending,
    timing: 'data',
    sql: 'SELECT 1',
  };
  const heldJobs: PostgresMigrationPrecondition = {
    id: 'held-jobs',
    migration: pending,
    timing: 'window',
    sql: 'SELECT 2;',
  };
  const predicates = [orphans, heldJobs];

  /** The ledger answers `applied`; the battery answers each predicate's count, or omits it. */
  function database(answers: {
    applied?: string[];
    counts: Record<string, number | null>;
  }) {
    return standIn((call) => {
      if (call.stdin.includes('to_regclass')) return { stdout: 'true\n' };
      if (call.stdin.includes('json_agg(json_build_object'))
        return {
          stdout: `${JSON.stringify(
            (answers.applied ?? []).map((name) => ({
              name,
              checksum: 'x',
              finished: true,
              rolledBack: false,
            })),
          )}\n`,
        };
      const lines = Object.entries(answers.counts)
        .filter(([, count]) => count !== null)
        .map(([id, count]) =>
          JSON.stringify({ id, count, sample: count ? [{ id: 7 }] : [] }),
        );
      return {
        stdout: `${lines.join('\n')}\n`,
        stderr: 'ERROR:  relation "x" does not exist',
      };
    });
  }

  test('a violated data predicate refuses before any SQL, naming the predicate and its count', async () => {
    const db = database({ counts: { orphans: 3, 'held-jobs': 0 } });
    const { maintenance, context } = await setupPostgresMaintenance(db.run);
    const failure = await maintenance
      .assertPreconditions(context, predicates, 'running')
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toMatchObject({ code: 'postgres-migration-preconditions-refused' });
    expect(String(failure)).toContain('orphans (20260102000000_add_status): 3 row(s)');
    // The offending rows reach the operator's result, never the refusal.
    expect(String(failure)).not.toContain('"id":7');
    const battery = db.calls.find((call) => call.stdin.startsWith('BEGIN ISOLATION'));
    expect(battery?.stdin).toStartWith(
      'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;',
    );
    expect(battery?.environment.PGOPTIONS).toBe('-c default_transaction_read_only=on');
    expect(battery?.stdin).toContain('WITH v AS (SELECT 2)\n');
    // Control: the same predicates, all clear, pass and answer each one.
    const clear = await setupPostgresMaintenance(
      database({ counts: { orphans: 0, 'held-jobs': 0 } }).run,
    );
    expect(
      (
        await clear.maintenance.assertPreconditions(clear.context, predicates, 'stopped')
      ).map((result) => result.outcome),
    ).toEqual(['clear', 'clear']);
  });

  test('a violated window predicate refuses only once the writers are stopped', async () => {
    const { maintenance, context } = await setupPostgresMaintenance(
      database({ counts: { orphans: 0, 'held-jobs': 2 } }).run,
    );
    const running = await maintenance.assertPreconditions(context, predicates, 'running');
    expect(running[1]).toMatchObject({
      outcome: 'violated',
      refuses: false,
      count: 2,
      sample: [{ id: 7 }],
    });
    expect(
      await codeOf(maintenance.assertPreconditions(context, predicates, 'stopped')),
    ).toBe('postgres-migration-preconditions-refused');
  });

  test('a predicate that did not run refuses as unknown', async () => {
    const { maintenance, context } = await setupPostgresMaintenance(
      database({ counts: { orphans: null, 'held-jobs': 0 } }).run,
    );
    const results = await maintenance.readPreconditions(context, predicates, 'running');
    expect(results[0]).toMatchObject({ outcome: 'unknown', refuses: true, count: null });
    expect(
      await codeOf(maintenance.assertPreconditions(context, predicates, 'running')),
    ).toBe('postgres-migration-preconditions-refused');
  });

  test('a migration the ledger records as finished is not judged again', async () => {
    const db = database({ applied: [pending], counts: { orphans: 3, 'held-jobs': 3 } });
    const { maintenance, context } = await setupPostgresMaintenance(db.run);
    expect(await maintenance.assertPreconditions(context, predicates, 'stopped')).toEqual(
      [],
    );
    expect(db.calls.some((call) => call.stdin.startsWith('BEGIN ISOLATION'))).toBe(false);
  });

  test('a session that cannot be opened and an ambiguous predicate list are refused', async () => {
    const down = standIn((call) =>
      call.stdin.startsWith('BEGIN ISOLATION')
        ? { exitCode: 2, stderr: 'server closed the connection' }
        : { stdout: call.stdin.includes('to_regclass') ? 'false\n' : '[]\n' },
    );
    const { maintenance, context } = await setupPostgresMaintenance(down.run);
    expect(
      await codeOf(maintenance.readPreconditions(context, predicates, 'stopped')),
    ).toBe('postgres-preconditions-unavailable');
    expect(
      await codeOf(
        maintenance.readPreconditions(
          context,
          [orphans, { ...heldJobs, id: 'orphans' }],
          'stopped',
        ),
      ),
    ).toBe('postgres-precondition-invalid');
  });
});

describe('the recovery proof refuses before it restores anything', () => {
  test('a project with its own backups names an absolute dump, and takes no backup of this adapter', async () => {
    expect(
      await codeOf(setupPostgresMaintenance(undefined, { backupDirectory: undefined })),
    ).toBe('postgres-declaration-invalid');
    const own = await setupPostgresMaintenance(standIn(() => ({})).run, {
      backupDirectory: undefined,
      retainedDump: async () => 'relative.dump',
    });
    expect(await codeOf(own.maintenance.backup(own.context))).toBe(
      'postgres-declaration-invalid',
    );
    expect(
      await codeOf(
        own.maintenance.verifyRecovery(own.context, { id: SHA, digest: 'f'.repeat(64) }),
      ),
    ).toBe('postgres-declaration-invalid');
  });

  test('an empty migration set, a migration that is no plain file, and a ledger without it', async () => {
    const ledger = standIn(async (call) => {
      const file = dumpTarget(call);
      if (file) await writeFile(file, 'PGDMP');
      return { stdout: call.stdin.includes('to_regclass') ? 'true\n' : '[]\n' };
    });
    const { root, maintenance, context } = await setupPostgresMaintenance(ledger.run);
    const evidence = await maintenance.backup(context);
    expect(
      await codeOf(
        maintenance.verifyRecovery({ ...context, pendingMigrations: [] }, evidence),
      ),
    ).toBe('postgres-recovery-migration-set-empty');
    expect(await codeOf(maintenance.verifyRecovery(context, evidence))).toBe(
      'postgres-migration-source-invalid',
    );
    const migrations = path.join(context.releaseRoot, 'db/migrations');
    const elsewhere = path.join(root, 'elsewhere');
    await mkdir(elsewhere, { recursive: true });
    await writeFile(path.join(elsewhere, 'migration.sql'), 'SELECT 1;');
    await mkdir(migrations, { recursive: true });
    await symlink(elsewhere, path.join(migrations, '20260102000000_add_status'));
    expect(await codeOf(maintenance.verifyRecovery(context, evidence))).toBe(
      'postgres-migration-source-invalid',
    );
    expect(
      await codeOf(
        maintenance.verifyRecovery(
          { ...context, pendingMigrations: ['../escape'] },
          evidence,
        ),
      ),
    ).toBe('postgres-migration-source-invalid');
    await mkdir(path.join(migrations, '20260103000000_plain'));
    await writeFile(
      path.join(migrations, '20260103000000_plain', 'migration.sql'),
      'SELECT 1;',
    );
    expect(
      await codeOf(
        maintenance.verifyRecovery(
          { ...context, pendingMigrations: ['20260103000000_plain'] },
          evidence,
        ),
      ),
    ).toBe('postgres-recovery-migration-history-mismatch');
    expect(ledger.calls.some((call) => call.program === 'pg_restore')).toBe(false);
  });
});
