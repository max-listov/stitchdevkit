import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isolatedPostgres } from '../../../../test/fixtures/isolated-postgres.ts';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createPostgresMaintenance,
  type PostgresMaintenanceDeclaration,
  type PostgresMigrationPrecondition,
} from '../src/adapters/index.ts';
import { codeOf } from './postgres-stand-in.ts';

const tempRoot = temporaryRoots();

/* initdb refuses root, so the cluster needs an ordinary account; the gate runs as one. */
const clusterTest = testRequiring(
  missingFrom(
    needs.command('pg_config'),
    process.getuid?.() === 0 ? 'an unprivileged account for PostgreSQL initdb' : null,
  ),
);

const SHA = 'd'.repeat(40);
const INIT = '20260101000000_init';
const ADD_STATUS = '20260102000000_add_status';
const LEDGER_DDL = `CREATE TABLE "_prisma_migrations" (
  "id" VARCHAR(36) PRIMARY KEY NOT NULL, "checksum" VARCHAR(64) NOT NULL,
  "finished_at" TIMESTAMPTZ, "migration_name" VARCHAR(255) NOT NULL, "logs" TEXT,
  "rolled_back_at" TIMESTAMPTZ, "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "applied_steps_count" INTEGER NOT NULL DEFAULT 0)`;
const MIGRATIONS = {
  [INIT]: 'CREATE TABLE accounts (id integer PRIMARY KEY, email text);',
  [ADD_STATUS]: "ALTER TABLE accounts ADD COLUMN status text NOT NULL DEFAULT 'active';",
};

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

/** A throwaway cluster, a release tree with two migrations, and the first one applied. */
async function cluster(extra: Partial<PostgresMaintenanceDeclaration> = {}) {
  const root = await tempRoot.shortRoot('pg-maint-');
  const postgres = await isolatedPostgres(root);
  const sql = (database: string, text: string) =>
    requireProcess(
      [
        postgres.psql,
        '-X',
        '-q',
        '-A',
        '-t',
        '-v',
        'ON_ERROR_STOP=1',
        '-h',
        postgres.socket,
        '-U',
        'fixture',
        '-d',
        database,
        '-c',
        text,
      ],
      root,
      { environment: postgres.environment },
    );
  const releaseRoot = path.join(root, 'release');
  for (const [name, text] of Object.entries(MIGRATIONS)) {
    await mkdir(path.join(releaseRoot, 'db/migrations', name), { recursive: true });
    await writeFile(path.join(releaseRoot, 'db/migrations', name, 'migration.sql'), text);
  }
  const record = (name: keyof typeof MIGRATIONS, checksum = sha256(MIGRATIONS[name])) =>
    sql(
      'app',
      `INSERT INTO "_prisma_migrations" (id, checksum, finished_at, migration_name)
       VALUES (gen_random_uuid()::text, '${checksum}', now(), '${name}')`,
    );
  await sql('postgres', 'CREATE DATABASE app');
  await sql('app', `${LEDGER_DDL}; ${MIGRATIONS[INIT]}`);
  await record(INIT);
  await sql('app', "INSERT INTO accounts VALUES (1, 'one@example.invalid'), (2, NULL)");
  const maintenance = createPostgresMaintenance({
    connectionVariable: 'DATABASE_URL',
    binDirectory: path.dirname(postgres.psql),
    backupDirectory: (context) => path.join(context.stateRoot, 'backups'),
    prismaMigrations: { directory: 'db/migrations' },
    ...extra,
  });
  const context = {
    sha: SHA,
    releaseRoot,
    stateRoot: path.join(root, 'state'),
    environment: {
      DATABASE_URL: `postgresql://fixture@localhost/app?host=${encodeURIComponent(postgres.socket)}`,
    },
    pendingMigrations: [ADD_STATUS],
  };
  return { postgres, sql, record, maintenance, context };
}

clusterTest(
  'a real dump is verified, and after the migration the recovery proof holds only for the schema it makes',
  async () => {
    const { postgres, sql, record, maintenance, context } = await cluster({
      requiredTableData: ['public.accounts'],
    });
    try {
      const evidence = await maintenance.backup(context);
      expect(await maintenance.backup(context)).toEqual(evidence);
      await maintenance.verifyBackup(context, evidence);
      // A project that keeps its own backups takes its own dump before the SQL.
      const ownDump = path.join(context.stateRoot, 'own.dump');
      await requireProcess(
        [
          path.join(path.dirname(postgres.psql), 'pg_dump'),
          '--format=custom',
          `--file=${ownDump}`,
          '-h',
          postgres.socket,
          '-U',
          'fixture',
          'app',
        ],
        context.stateRoot,
        { environment: postgres.environment },
      );

      // The window's SQL, as the migrate command would run it.
      await sql('app', MIGRATIONS[ADD_STATUS]);
      await record(ADD_STATUS);
      const proof = await maintenance.verifyRecovery(context, evidence);
      expect(proof).toMatchObject({ backup: evidence, appliedMigrations: [ADD_STATUS] });
      expect(proof.schemaDigest).toBe(proof.expectedSchemaDigest);
      const scratch =
        "SELECT count(*) FROM pg_database WHERE datname LIKE 'devkit_recovery_%'";
      expect(await sql('postgres', scratch)).toBe('0');

      // The same proof from the project's own dump, which the project authenticated itself.
      const ownBackups = createPostgresMaintenance({
        connectionVariable: 'DATABASE_URL',
        binDirectory: path.dirname(postgres.psql),
        prismaMigrations: { directory: 'db/migrations' },
        retainedDump: async (_context, backup) => {
          expect(backup).toEqual(evidence);
          return ownDump;
        },
      });
      expect(await ownBackups.verifyRecovery(context, evidence)).toEqual(proof);

      // A schema change nobody sealed refuses the proof, and the scratch database is still dropped.
      await sql('app', 'ALTER TABLE accounts ADD COLUMN unsealed integer');
      expect(await codeOf(maintenance.verifyRecovery(context, evidence))).toBe(
        'postgres-recovery-schema-mismatch',
      );
      expect(await sql('postgres', scratch)).toBe('0');
      await sql('app', 'ALTER TABLE accounts DROP COLUMN unsealed');
      expect(await codeOf(maintenance.verifyRecovery(context, evidence))).toBe(
        'resolved',
      );

      // A ledger row with other bytes than the release tree is no proof either.
      await sql(
        'app',
        `UPDATE "_prisma_migrations" SET checksum = '${'0'.repeat(64)}' WHERE migration_name = '${ADD_STATUS}'`,
      );
      expect(await codeOf(maintenance.verifyRecovery(context, evidence))).toBe(
        'postgres-recovery-migration-history-mismatch',
      );
      await sql(
        'app',
        `UPDATE "_prisma_migrations" SET checksum = '${sha256(MIGRATIONS[ADD_STATUS])}' WHERE migration_name = '${ADD_STATUS}'`,
      );
      expect(await codeOf(maintenance.verifyRecovery(context, evidence))).toBe(
        'resolved',
      );
    } finally {
      await postgres.stop();
    }
  },
);

clusterTest(
  'pg_restore refuses a dump it cannot read, a dump of nothing, and a dump without a required table',
  async () => {
    const { postgres, sql, maintenance, context } = await cluster();
    try {
      const evidence = await maintenance.backup(context);
      const dump = path.join(context.stateRoot, 'backups', `${SHA}.dump`);
      // Cut the dump and record the cut bytes as if they were the backup: only pg_restore can tell.
      const cut = (await readFile(dump)).subarray(0, 100);
      await writeFile(dump, cut);
      const recordFile = `${dump}.json`;
      const digest = sha256(cut);
      const published = JSON.parse(await readFile(recordFile, 'utf8'));
      await writeFile(
        recordFile,
        JSON.stringify({ ...published, bytes: cut.byteLength, sha256: digest }),
      );
      expect(
        await codeOf(maintenance.verifyBackup(context, { id: evidence.id, digest })),
      ).toBe('postgres-backup-unreadable');

      await sql('postgres', 'CREATE DATABASE nothing');
      const empty = {
        ...context,
        sha: 'e'.repeat(40),
        environment: {
          DATABASE_URL: context.environment.DATABASE_URL.replace('/app?', '/nothing?'),
        },
      };
      expect(
        await codeOf(maintenance.verifyBackup(empty, await maintenance.backup(empty))),
      ).toBe('postgres-backup-empty');

      const strict = createPostgresMaintenance({
        connectionVariable: 'DATABASE_URL',
        binDirectory: path.dirname(postgres.psql),
        backupDirectory: (one) => path.join(one.stateRoot, 'strict'),
        prismaMigrations: { directory: 'db/migrations' },
        requiredTableData: ['public.payments'],
      });
      expect(
        await codeOf(strict.verifyBackup(context, await strict.backup(context))),
      ).toBe('postgres-backup-table-data-missing');
    } finally {
      await postgres.stop();
    }
  },
);

clusterTest(
  'the preconditions read one read-only snapshot of the live database before any SQL',
  async () => {
    const { postgres, sql, maintenance, context } = await cluster();
    try {
      const missingEmail: PostgresMigrationPrecondition = {
        id: 'missing-email',
        migration: ADD_STATUS,
        timing: 'data',
        sql: 'SELECT id FROM accounts WHERE email IS NULL',
      };
      expect(
        await codeOf(maintenance.assertPreconditions(context, [missingEmail], 'running')),
      ).toBe('postgres-migration-preconditions-refused');
      const results = await maintenance.readPreconditions(
        context,
        [missingEmail],
        'running',
      );
      expect(results).toEqual([
        {
          id: missingEmail.id,
          migration: ADD_STATUS,
          timing: 'data',
          outcome: 'violated',
          refuses: true,
          count: 1,
          sample: [{ id: 2 }],
        },
      ]);

      // The session cannot write. A sequence is the write a rollback does not undo, so only a
      // read-only session refuses it: the predicate does not run, and the sequence stays unused.
      await sql('app', 'CREATE SEQUENCE probe_sequence');
      const writer: PostgresMigrationPrecondition = {
        id: 'writer',
        migration: ADD_STATUS,
        timing: 'data',
        sql: "SELECT nextval('probe_sequence') AS id",
      };
      const missingTable = {
        ...missingEmail,
        id: 'missing-table',
        sql: 'SELECT 1 FROM absent',
      };
      const answers = await maintenance.readPreconditions(
        context,
        [writer, missingTable],
        'running',
      );
      expect(answers.map((answer) => answer.outcome)).toEqual(['unknown', 'unknown']);
      expect(await sql('app', 'SELECT is_called FROM probe_sequence')).toBe('f');

      // Control: once the data is fixed the same predicate passes.
      await sql('app', "UPDATE accounts SET email = 'two@example.invalid' WHERE id = 2");
      expect(
        (await maintenance.assertPreconditions(context, [missingEmail], 'stopped'))[0]
          ?.outcome,
      ).toBe('clear');

      // A migration the ledger records as finished is not judged again.
      expect(
        await maintenance.assertPreconditions(
          { ...context, pendingMigrations: [INIT] },
          [{ ...missingEmail, migration: INIT, sql: 'SELECT 1 FROM absent' }],
          'stopped',
        ),
      ).toEqual([]);
    } finally {
      await postgres.stop();
    }
  },
);
