import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commandText, requireExitZero, runFiniteCommand } from 'stitchdevkit';
import {
  type DatabaseMaintenanceEvidence,
  migrateRelease,
  prepareDatabaseMaintenance,
  type ReleaseOptions,
  ReleaseOptionsSchema,
  readDatabaseMaintenanceEvidence,
} from 'stitchdevkit/release/artifacts';
import { portableVariant } from './portable-project.ts';

const [root, psql, socket] = process.argv.slice(2);
if (!root || !psql || !socket) throw new Error('Isolated PostgreSQL inputs required');

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

async function query(database: string, sql: string): Promise<string> {
  if (!root || !psql || !socket) throw new Error('Isolated PostgreSQL inputs required');
  const result = await runFiniteCommand({
    argv: [
      psql,
      '-X',
      '-A',
      '-t',
      '-v',
      'ON_ERROR_STOP=1',
      '-h',
      socket,
      '-U',
      'fixture',
      '-d',
      database,
      '-c',
      sql,
    ],
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 65536 } },
    timeoutMs: 15000,
  });
  requireExitZero(result, 'isolated SQL');
  return commandText(result, 'stdout', { trim: true });
}

const sql =
  'DROP TABLE protected_table; ALTER TABLE kept_table DROP COLUMN protected_value; INSERT INTO migration_history VALUES (1);';
const migration = '001_destructive';
const digest = sha256(sql);

async function input(mode: 'guard' | 'allow' | 'prepare') {
  if (!root || !psql || !socket) throw new Error('Isolated PostgreSQL inputs required');
  const database = `conformance_${mode}`;
  await query('postgres', `CREATE DATABASE ${database}`);
  await query(
    database,
    `
    CREATE TABLE protected_table (id integer PRIMARY KEY, value text);
    INSERT INTO protected_table VALUES (7, 'must survive');
    CREATE TABLE kept_table (id integer PRIMARY KEY, protected_value text);
    INSERT INTO kept_table VALUES (9, 'must also survive');
    CREATE TABLE migration_history (id integer PRIMARY KEY);
  `,
  );
  const caseRoot = path.join(root, mode);
  const runtimeRoot = path.join(caseRoot, 'runtime');
  const sha =
    mode === 'guard'
      ? 'a'.repeat(40)
      : mode === 'allow'
        ? 'b'.repeat(40)
        : 'c'.repeat(40);
  const releaseRoot = path.join(runtimeRoot, 'releases', sha);
  const environmentFile = path.join(caseRoot, 'environment');
  await mkdir(releaseRoot, { recursive: true });
  await writeFile(environmentFile, '', { mode: 0o600 });
  const events: string[] = [];
  let surface: 'active' | 'inactive' = 'inactive';
  let running = true;
  const inspect = () =>
    ({
      surface,
      processes: {
        'example-api': running ? 'running' : 'stopped',
        'example-web': running ? 'running' : 'stopped',
      },
      details: `${surface}/${running}`,
    }) satisfies DatabaseMaintenanceEvidence['initialInspection'];
  const initial = inspect();
  const before = await snapshot(database);
  const refusal = new Error('consumer safety guard refused destructive SQL');
  const backupFile = path.join(caseRoot, 'backup');
  const compatibility = [
    {
      migration,
      basis: 'compatibility-verdict',
      reason: 'Exact destructive bytes require a verified maintenance window.',
      compatibility: 'maintenance-required',
      sha256: digest,
    } satisfies NonNullable<DatabaseMaintenanceEvidence['compatibility']>[number],
  ];
  const project = portableVariant(
    {
      processSupervisor: {
        id: 'isolated-consumer-supervisor',
        inspect: async () => ({}),
        plan: async () => ({}),
        activate: async () => {
          throw new Error('Candidate activation must not run');
        },
        assertHealthy: async () => {},
      },
      database: {
        adapter: {
          id: 'isolated-consumer-postgres',
          safetyPolicy: () => ({
            migrationsRoot: 'migrations',
            migrationFile: 'migration.sql',
            unsafeSqlPattern: 'DROP',
            reviewedMigrations: [migration],
          }),
          async inspect() {
            const applied = await query(
              database,
              'SELECT count(*) FROM migration_history',
            );
            return {
              ready: applied === '1',
              pending: applied === '1' ? [] : [migration],
              details: applied,
            };
          },
          async assertSafe() {
            events.push('assert-safe');
            assert.equal(digest, sha256(sql));
            return compatibility;
          },
        },
        migrate: {
          executable: psql,
          args: [
            '-X',
            '-v',
            'ON_ERROR_STOP=1',
            '-h',
            socket,
            '-U',
            'fixture',
            '-d',
            database,
            '-c',
            sql,
          ],
        },
        maintenance: {
          id: 'isolated-consumer-maintenance',
          processes: ['example-api', 'example-web'],
          inspect: async () => inspect(),
          async enter() {
            events.push('enter');
            surface = 'active';
          },
          async quiesce() {
            events.push('quiesce');
            running = false;
          },
          async backup() {
            events.push('backup');
            assert.equal(running, false);
            const bytes = await snapshot(database);
            await writeFile(backupFile, bytes);
            return { id: 'isolated-backup', digest: sha256(bytes) };
          },
          async verifyBackup(_context, backup) {
            events.push('verify-backup');
            assert.equal(running, false);
            assert.equal(backup.digest, sha256(await readFile(backupFile, 'utf8')));
            if (mode === 'guard') throw refusal;
          },
          async recoverBeforeMutation(_context, previous) {
            events.push('recover');
            surface = previous.surface;
            running = previous.processes['example-api'] === 'running';
          },
          async exit() {
            surface = 'inactive';
          },
        },
      },
    },
    { repositoryRoot: path.join(caseRoot, 'repository'), runtimeRoot, environmentFile },
  );
  const options: ReleaseOptions = ReleaseOptionsSchema.parse({
    command: 'verify',
    project,
    sha,
  });
  return { options, database, events, before, refusal, initial, compatibility, inspect };
}

async function snapshot(database: string): Promise<string> {
  return query(
    database,
    `SELECT json_build_array(
    (SELECT json_agg(row_to_json(t) ORDER BY id) FROM protected_table t),
    (SELECT json_agg(row_to_json(t) ORDER BY id) FROM kept_table t),
    (SELECT json_agg(row_to_json(t) ORDER BY id) FROM migration_history t),
    (SELECT json_agg(attname ORDER BY attnum) FROM pg_attribute
      WHERE attrelid='kept_table'::regclass AND attnum>0 AND NOT attisdropped)
  )`,
  );
}

const prepared = await input('prepare');
const preparedEvidence = await prepareDatabaseMaintenance({
  options: prepared.options,
  privateEnvironment: {},
  pendingMigrations: [migration],
  compatibility: prepared.compatibility,
});
assert.equal(preparedEvidence.status, 'backup-verified');
assert.equal(preparedEvidence.mutationStartedAt, null);
assert.equal(await snapshot(prepared.database), prepared.before);
assert.equal(prepared.inspect().surface, 'active');

const denied = await input('guard');
await assert.rejects(
  migrateRelease(denied.options),
  (error: unknown) => error === denied.refusal,
);
const recovered = await readDatabaseMaintenanceEvidence(denied.options);
assert.equal(recovered?.status, 'recovered');
assert.equal(recovered?.recovery, 'restored-before-mutation');
assert.equal(recovered?.mutationStartedAt, null);
assert.deepEqual(denied.inspect(), denied.initial);
assert.equal(await snapshot(denied.database), denied.before);
assert.deepEqual(denied.events, [
  'assert-safe',
  'enter',
  'quiesce',
  'backup',
  'verify-backup',
  'recover',
]);

const allowed = await input('allow');
const migrated = await migrateRelease(allowed.options);
assert.equal(migrated.maintenance?.status, 'migrated');
assert.equal(migrated.migrationsApplied, true);
assert.equal(
  await query(allowed.database, "SELECT to_regclass('protected_table') IS NULL"),
  't',
);
assert.equal(
  await query(
    allowed.database,
    "SELECT count(*) FROM pg_attribute WHERE attrelid='kept_table'::regclass AND attname='protected_value' AND NOT attisdropped",
  ),
  '0',
);
assert.equal(
  await query(allowed.database, 'SELECT count(*) FROM migration_history'),
  '1',
);
assert.equal(await query(allowed.database, 'SELECT id FROM kept_table'), '9');
assert.deepEqual(allowed.events, [
  'assert-safe',
  'enter',
  'quiesce',
  'backup',
  'verify-backup',
]);
console.log(
  'packed maintenance: prepare, guard recovery, reachable destructive SQL controls passed',
);
