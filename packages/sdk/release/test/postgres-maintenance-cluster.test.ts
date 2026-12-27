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
import {
  requireProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runFiniteCommand } from '../../src/command.ts';
import { postgresClient } from '../src/adapters/postgres-connection.ts';
import {
  createPostgresMaintenance,
  type PostgresMaintenanceDeclaration,
} from '../src/adapters/postgres-maintenance.ts';
import type { PostgresMigrationPrecondition } from '../src/adapters/postgres-preconditions.ts';
import { verifyPostgresRecovery } from '../src/adapters/postgres-recovery.ts';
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

clusterTest(
  'verifyRecovery restores a database with an untrusted extension under a non-superuser CREATEDB role via scratchTemplate',
  async () => {
    const root = await tempRoot.shortRoot('pg-untrusted-');
    const postgres = await isolatedPostgres(root);
    const sqlAs = (user: string, database: string, text: string) =>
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
          user,
          '-d',
          database,
          '-c',
          text,
        ],
        root,
        { environment: postgres.environment },
      );
    try {
      // Pick an untrusted extension installed on this host (preferring vector, then standard contrib).
      const candidateExt = (
        await sqlAs(
          'fixture',
          'postgres',
          `SELECT name FROM pg_available_extension_versions
           WHERE NOT trusted AND name IN ('vector', 'file_fdw', 'amcheck', 'dblink', 'bloom')
           ORDER BY array_position(ARRAY['vector', 'file_fdw', 'amcheck', 'dblink', 'bloom'], name)
           LIMIT 1`,
        )
      ).trim();
      expect(candidateExt.length).toBeGreaterThan(0);

      // Provision a non-superuser role with CREATEDB and a superuser-prepared template database.
      await sqlAs(
        'fixture',
        'postgres',
        'CREATE ROLE app_user LOGIN NOSUPERUSER CREATEDB',
      );
      await sqlAs(
        'fixture',
        'postgres',
        'CREATE DATABASE template_untrusted IS_TEMPLATE true',
      );
      await sqlAs('fixture', 'template_untrusted', `CREATE EXTENSION "${candidateExt}"`);

      await sqlAs('fixture', 'postgres', 'CREATE DATABASE app OWNER app_user');
      await sqlAs('fixture', 'app', `CREATE EXTENSION "${candidateExt}"`);
      await sqlAs('app_user', 'app', `${LEDGER_DDL}; ${MIGRATIONS[INIT]}`);
      await sqlAs(
        'app_user',
        'app',
        "COMMENT ON TABLE accounts IS 'user accounts comment preserved across restore'",
      );
      await sqlAs(
        'app_user',
        'app',
        `INSERT INTO "_prisma_migrations" (id, checksum, finished_at, migration_name)
         VALUES (gen_random_uuid()::text, '${sha256(MIGRATIONS[INIT])}', now(), '${INIT}')`,
      );
      await sqlAs(
        'app_user',
        'app',
        "INSERT INTO accounts VALUES (1, 'one@example.invalid')",
      );

      // Confirm runtime role is strictly non-superuser with CREATEDB.
      expect(
        (
          await sqlAs(
            'app_user',
            'app',
            'SELECT rolsuper, rolcreatedb FROM pg_roles WHERE rolname = current_user',
          )
        ).trim(),
      ).toBe('f|t');

      const releaseRoot = path.join(root, 'release');
      for (const [name, text] of Object.entries(MIGRATIONS)) {
        await mkdir(path.join(releaseRoot, 'db/migrations', name), { recursive: true });
        await writeFile(
          path.join(releaseRoot, 'db/migrations', name, 'migration.sql'),
          text,
        );
      }

      const context = {
        sha: SHA,
        releaseRoot,
        stateRoot: path.join(root, 'state'),
        environment: {
          DATABASE_URL: `postgresql://app_user@localhost/app?host=${encodeURIComponent(postgres.socket)}`,
        },
        pendingMigrations: [ADD_STATUS],
      };

      const withoutTemplate = createPostgresMaintenance({
        connectionVariable: 'DATABASE_URL',
        binDirectory: path.dirname(postgres.psql),
        backupDirectory: (ctx) => path.join(ctx.stateRoot, 'backups'),
        prismaMigrations: { directory: 'db/migrations' },
      });
      const withTemplate = createPostgresMaintenance({
        connectionVariable: 'DATABASE_URL',
        binDirectory: path.dirname(postgres.psql),
        backupDirectory: (ctx) => path.join(ctx.stateRoot, 'backups'),
        prismaMigrations: { directory: 'db/migrations' },
        scratchTemplate: 'template_untrusted',
      });

      const evidence = await withTemplate.backup(context);
      await withTemplate.verifyBackup(context, evidence);

      // Confirm the dump carries both EXTENSION and COMMENT - EXTENSION entries.
      const toc = await requireProcess(
        [
          path.join(path.dirname(postgres.psql), 'pg_restore'),
          '--list',
          path.join(context.stateRoot, 'backups', `${SHA}.dump`),
        ],
        root,
        { environment: postgres.environment },
      );
      expect(toc).toContain(`EXTENSION - ${candidateExt}`);
      expect(toc).toContain(`COMMENT - EXTENSION ${candidateExt}`);

      // Apply the sealed migration as the non-superuser application role.
      await sqlAs('app_user', 'app', MIGRATIONS[ADD_STATUS]);
      await sqlAs(
        'app_user',
        'app',
        `INSERT INTO "_prisma_migrations" (id, checksum, finished_at, migration_name)
         VALUES (gen_random_uuid()::text, '${sha256(MIGRATIONS[ADD_STATUS])}', now(), '${ADD_STATUS}')`,
      );

      const scratchCount = () =>
        sqlAs(
          'fixture',
          'postgres',
          "SELECT count(*) FROM pg_database WHERE datname LIKE 'devkit_recovery_%'",
        );

      // Negative control 1: default template0 fails closed for non-superuser on untrusted extension,
      // and still cleans up the scratch database.
      expect(await codeOf(withoutTemplate.verifyRecovery(context, evidence))).toBe(
        'postgres-recovery-restore-failed',
      );
      expect((await scratchCount()).trim()).toBe('0');

      // Positive control: scratchTemplate with preinstalled extension succeeds under non-superuser
      // while preserving table comments and exact schema digest equality.
      const proof = await withTemplate.verifyRecovery(context, evidence);
      expect(proof).toMatchObject({ backup: evidence, appliedMigrations: [ADD_STATUS] });
      expect(proof.schemaDigest).toBe(proof.expectedSchemaDigest);
      expect((await scratchCount()).trim()).toBe('0');

      // Negative control 2: unsealed schema drift still fails closed and drops the scratch database.
      await sqlAs('app_user', 'app', 'ALTER TABLE accounts ADD COLUMN unsealed integer');
      expect(await codeOf(withTemplate.verifyRecovery(context, evidence))).toBe(
        'postgres-recovery-schema-mismatch',
      );
      expect((await scratchCount()).trim()).toBe('0');
      await sqlAs('app_user', 'app', 'ALTER TABLE accounts DROP COLUMN unsealed');
      expect(await codeOf(withTemplate.verifyRecovery(context, evidence))).toBe(
        'resolved',
      );
    } finally {
      await postgres.stop();
    }
  },
  30_000,
);

clusterTest(
  'non-superuser CREATEDB recovery drops scratch database across transient superuser and lingering own sessions, and fails closed when a superuser stays connected',
  async () => {
    const root = await tempRoot.shortRoot('pg-drop-race-');
    const postgres = await isolatedPostgres(root);
    const sqlAs = (role: string, database: string, text: string) =>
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
          role,
          '-d',
          database,
          '-c',
          text,
        ],
        root,
        { environment: postgres.environment },
      );

    /** Start a real psql session on `database` and wait until PostgreSQL confirms it is connected. */
    const openSession = async (role: string, database: string, holdSeconds: number) => {
      const child = spawnUnderTest(
        [
          postgres.psql,
          '-X',
          '-q',
          '-A',
          '-t',
          '-h',
          postgres.socket,
          '-U',
          role,
          '-d',
          database,
          '-c',
          "SELECT 'CONNECTED'",
          '-c',
          `SELECT pg_sleep(${holdSeconds})`,
        ],
        {
          cwd: root,
          env: postgres.environment,
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      const reader = child.stdout.getReader();
      let seen = '';
      const decoder = new TextDecoder();
      while (!seen.includes('CONNECTED')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        seen += decoder.decode(chunk.value, { stream: true });
      }
      reader.releaseLock();
      expect(seen).toContain('CONNECTED');
      return child;
    };

    const activeHolders: Bun.Subprocess<'ignore', 'pipe', 'pipe'>[] = [];
    try {
      await sqlAs(
        'fixture',
        'postgres',
        'CREATE ROLE app_user LOGIN NOSUPERUSER CREATEDB',
      );
      await sqlAs('fixture', 'postgres', 'CREATE DATABASE app OWNER app_user');
      await sqlAs('app_user', 'app', `${LEDGER_DDL}; ${MIGRATIONS[INIT]}`);
      await sqlAs(
        'app_user',
        'app',
        `INSERT INTO "_prisma_migrations" (id, checksum, finished_at, migration_name)
         VALUES (gen_random_uuid()::text, '${sha256(MIGRATIONS[INIT])}', now(), '${INIT}')`,
      );
      await sqlAs(
        'app_user',
        'app',
        "INSERT INTO accounts VALUES (1, 'one@example.invalid')",
      );
      expect(
        (
          await sqlAs(
            'app_user',
            'app',
            'SELECT rolsuper, rolcreatedb FROM pg_roles WHERE rolname = current_user',
          )
        ).trim(),
      ).toBe('f|t');

      const releaseRoot = path.join(root, 'release');
      for (const [name, text] of Object.entries(MIGRATIONS)) {
        await mkdir(path.join(releaseRoot, 'db/migrations', name), { recursive: true });
        await writeFile(
          path.join(releaseRoot, 'db/migrations', name, 'migration.sql'),
          text,
        );
      }

      const context = {
        sha: SHA,
        releaseRoot,
        stateRoot: path.join(root, 'state'),
        environment: {
          DATABASE_URL: `postgresql://app_user@localhost/app?host=${encodeURIComponent(postgres.socket)}`,
        },
        pendingMigrations: [ADD_STATUS],
      };

      const baseDeclaration = {
        connectionVariable: 'DATABASE_URL',
        binDirectory: path.dirname(postgres.psql),
        backupDirectory: (ctx: { stateRoot: string }) =>
          path.join(ctx.stateRoot, 'backups'),
        prismaMigrations: { directory: 'db/migrations' },
      };
      const maintenance = createPostgresMaintenance(baseDeclaration);
      const evidence = await maintenance.backup(context);
      await sqlAs('app_user', 'app', MIGRATIONS[ADD_STATUS]);
      await sqlAs(
        'app_user',
        'app',
        `INSERT INTO "_prisma_migrations" (id, checksum, finished_at, migration_name)
         VALUES (gen_random_uuid()::text, '${sha256(MIGRATIONS[ADD_STATUS])}', now(), '${ADD_STATUS}')`,
      );

      const scratchCount = () =>
        sqlAs(
          'fixture',
          'postgres',
          "SELECT count(*) FROM pg_database WHERE datname LIKE 'devkit_recovery_%'",
        );

      // Positive control: right before DROP starts, attach BOTH a lingering non-superuser own-role
      // session (30s) AND a transient superuser session (0.35s) to the scratch DB.
      let injectedPositive = false;
      const positiveHolders: Bun.Subprocess<'ignore', 'pipe', 'pipe'>[] = [];
      const positiveDeclaration: PostgresMaintenanceDeclaration = {
        ...baseDeclaration,
        run: async (spec) => {
          const sqlArg = spec.argv[spec.argv.indexOf('-c') + 1] ?? '';
          const alterMatch =
            /^ALTER DATABASE "([^"]+)" WITH \(ALLOW_CONNECTIONS false\)$/.exec(sqlArg);
          if (alterMatch?.[1] && !injectedPositive) {
            injectedPositive = true;
            const own = await openSession('app_user', alterMatch[1], 30);
            const transientSuper = await openSession('fixture', alterMatch[1], 0.35);
            positiveHolders.push(own, transientSuper);
            activeHolders.push(own, transientSuper);
          }
          return runFiniteCommand(spec);
        },
      };
      const proof = await verifyPostgresRecovery(
        context,
        evidence,
        positiveDeclaration,
        postgresClient(context, positiveDeclaration),
        { dropRetry: { deadlineMs: 10_000, initialDelayMs: 50, maxDelayMs: 150 } },
      );
      expect(injectedPositive).toBe(true);
      expect(proof.schemaDigest).toBe(proof.expectedSchemaDigest);
      expect((await scratchCount()).trim()).toBe('0');
      for (const holder of positiveHolders) await stopProcessGroup(holder);

      // Negative control: a persistent superuser session held past the retry deadline still fails
      // closed with postgres-recovery-scratch-left and preserves PostgreSQL's refusal diagnostic.
      let persistentScratch = '';
      const negativeHolders: Bun.Subprocess<'ignore', 'pipe', 'pipe'>[] = [];
      const negativeDeclaration: PostgresMaintenanceDeclaration = {
        ...baseDeclaration,
        run: async (spec) => {
          const sqlArg = spec.argv[spec.argv.indexOf('-c') + 1] ?? '';
          const alterMatch =
            /^ALTER DATABASE "([^"]+)" WITH \(ALLOW_CONNECTIONS false\)$/.exec(sqlArg);
          if (alterMatch?.[1] && persistentScratch === '') {
            persistentScratch = alterMatch[1];
            const persistentSuper = await openSession('fixture', persistentScratch, 30);
            negativeHolders.push(persistentSuper);
            activeHolders.push(persistentSuper);
          }
          return runFiniteCommand(spec);
        },
      };
      const failure = await verifyPostgresRecovery(
        context,
        evidence,
        negativeDeclaration,
        postgresClient(context, negativeDeclaration),
        { dropRetry: { deadlineMs: 300, initialDelayMs: 50, maxDelayMs: 100 } },
      ).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ code: 'postgres-recovery-scratch-left' });
      expect(String(failure)).toContain('is being accessed by other users');
      for (const holder of negativeHolders) await stopProcessGroup(holder);
      if (persistentScratch) {
        await sqlAs(
          'fixture',
          'postgres',
          `DROP DATABASE IF EXISTS "${persistentScratch}" WITH (FORCE)`,
        );
      }
      expect((await scratchCount()).trim()).toBe('0');
    } finally {
      for (const holder of activeHolders) await stopProcessGroup(holder);
      await postgres.stop();
    }
  },
  30_000,
);
