import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createPrismaMigrationAdapter,
  DEFAULT_PRISMA_UNSAFE_SQL_PATTERN,
  PrismaMigrationAdapterInputSchema,
} from '../src/adapters/prisma-migrations.ts';
import type { ReleaseDatabaseAdapter } from '../src/contract/database-adapters.ts';
import { assertIncomingMigrationsSafe } from '../src/engine/incoming-migrations.ts';

const tempRoot = temporaryRoots();
const DEFAULT_SCHEMA = 'prisma/schema.prisma';
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

async function writeMigrationSql(
  root: string,
  migrationsRoot: string,
  migration: string,
  sql: string,
): Promise<void> {
  const directory = path.join(root, migrationsRoot, migration);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'migration.sql'), sql);
}

const assertPendingSafe = (
  adapter: ReleaseDatabaseAdapter,
  releaseRoot: string,
  migration: string,
) =>
  adapter.assertSafe(
    { releaseRoot, environment: {} },
    { ready: false, pending: [migration], details: migration },
  );

async function createFakePrismaRelease(options: {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}): Promise<{ readonly root: string; readonly recordDirectory: string }> {
  const root = await tempRoot('prisma-adapter-');
  const binDirectory = path.join(root, 'node_modules', '.bin');
  const recordDirectory = path.join(root, '.fake-prisma');
  await mkdir(binDirectory, { recursive: true });
  await mkdir(recordDirectory, { recursive: true });
  await writeFile(path.join(recordDirectory, 'exit-code.txt'), String(options.exitCode));
  if (options.stdout !== undefined)
    await writeFile(path.join(recordDirectory, 'stdout.txt'), options.stdout);
  if (options.stderr !== undefined)
    await writeFile(path.join(recordDirectory, 'stderr.txt'), options.stderr);
  const script = [
    '#!/bin/sh',
    'fixture_dir="$(dirname "$0")/../../.fake-prisma"',
    'printf "%s\\n" "$@" > "$fixture_dir/args.txt"',
    'printf "%s" "$DATABASE_URL" > "$fixture_dir/database-url.txt"',
    '[ -f "$fixture_dir/stdout.txt" ] && cat "$fixture_dir/stdout.txt"',
    '[ -f "$fixture_dir/stderr.txt" ] && cat "$fixture_dir/stderr.txt" >&2',
    'exit "$(cat "$fixture_dir/exit-code.txt")"',
    '',
  ].join('\n');
  await writeFile(path.join(binDirectory, 'prisma'), script, { mode: 0o700 });
  return { root, recordDirectory };
}

function git(cwd: string, ...args: string[]): Promise<string> {
  return requireProcess(['git', ...args], cwd, {
    environmentWith: {
      GIT_AUTHOR_NAME: 'fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
  });
}

describe('createPrismaMigrationAdapter configuration and policy', () => {
  test('auto-derives migrationsRoot from schema path and exposes default safetyPolicy', () => {
    const standard = createPrismaMigrationAdapter({ schema: DEFAULT_SCHEMA });
    expect(standard.id).toBe('prisma');
    expect(standard.safetyPolicy()).toEqual({
      compatibilityVerdictsRequired: false,
      migrationsRoot: 'prisma/migrations',
      migrationFile: 'migration.sql',
      unsafeSqlPattern: DEFAULT_PRISMA_UNSAFE_SQL_PATTERN,
      reviewedMigrations: [],
    });
    const nested = createPrismaMigrationAdapter({
      schema: 'packages/db/prisma/schema.prisma',
    });
    expect(nested.safetyPolicy().migrationsRoot).toBe('packages/db/prisma/migrations');
    expect(
      createPrismaMigrationAdapter({ schema: 'schema.prisma' }).safetyPolicy()
        .migrationsRoot,
    ).toBe('migrations');
  });

  test('honors explicit migrationsRoot, custom id, and custom unsafeSqlPattern', async () => {
    const adapter = createPrismaMigrationAdapter({
      id: 'analytics-prisma',
      schema: 'packages/db/prisma/schema.prisma',
      migrationsRoot: 'packages/db/custom-migrations',
      unsafeSqlPattern: '\\bRENAME\\s+TO\\b',
    });
    expect(adapter.id).toBe('analytics-prisma');
    expect(adapter.safetyPolicy()).toEqual({
      compatibilityVerdictsRequired: false,
      migrationsRoot: 'packages/db/custom-migrations',
      migrationFile: 'migration.sql',
      unsafeSqlPattern: '\\bRENAME\\s+TO\\b',
      reviewedMigrations: [],
    });
    const root = await tempRoot('prisma-custom-root-');
    const migration = '20261207120000_rename_table';
    await writeMigrationSql(
      root,
      'packages/db/custom-migrations',
      migration,
      'ALTER TABLE "Old" RENAME TO "New";\n',
    );
    await expect(assertPendingSafe(adapter, root, migration)).rejects.toThrow(
      'requires a maintenance verdict: detected RENAME TO',
    );
  });

  test('rejects invalid schema, migrationsRoot, databaseUrlEnv, regex, and unknown keys', () => {
    const schema = DEFAULT_SCHEMA;
    for (const bad of [
      '',
      '../foo',
      'prisma/../schema.prisma',
      '/abs/path',
      'foo\\bar',
      'prisma/',
      '.',
      './prisma/schema.prisma',
      'prisma//schema.prisma',
      ' prisma/schema.prisma ',
    ]) {
      expect(() => createPrismaMigrationAdapter({ schema: bad })).toThrow();
      expect(() =>
        createPrismaMigrationAdapter({ schema, migrationsRoot: bad }),
      ).toThrow();
    }
    for (const databaseUrlEnv of ['', 'database_url', '1DB_URL', 'DB-URL', 'DB URL']) {
      expect(() => createPrismaMigrationAdapter({ schema, databaseUrlEnv })).toThrow();
    }
    expect(() => createPrismaMigrationAdapter({ schema, id: '   ' })).toThrow();
    expect(() =>
      createPrismaMigrationAdapter({ schema, unsafeSqlPattern: '[unterminated' }),
    ).toThrow('Invalid Prisma migration unsafeSqlPattern');
    expect(
      PrismaMigrationAdapterInputSchema.safeParse({ schema, unexpectedKey: true })
        .success,
    ).toBe(false);
  });
});

describe('createPrismaMigrationAdapter SQL safety scanning', () => {
  const safeCases: ReadonlyArray<readonly [string, string]> = [
    ['CREATE TABLE', 'CREATE TABLE "User" ("id" TEXT PRIMARY KEY, "email" TEXT);\n'],
    ['ADD COLUMN', 'ALTER TABLE "User" ADD COLUMN "displayName" TEXT;\n'],
    [
      'ALTER COLUMN SET DEFAULT followed by CREATE TYPE across semicolon',
      'ALTER TABLE "T" ALTER COLUMN "x" SET DEFAULT 1;\nCREATE TYPE "E" AS ENUM (\'a\');\n',
    ],
    [
      'ALTER COLUMN DROP NOT NULL and non-keyword column name',
      'ALTER TABLE "T" ALTER COLUMN "x" DROP NOT NULL;\nALTER TABLE "T" ADD COLUMN "truncated" BOOLEAN DEFAULT false;\n',
    ],
  ];
  for (const [label, sql] of safeCases) {
    test(`admits safe SQL: ${label}`, async () => {
      const root = await tempRoot('prisma-safe-sql-');
      const migration = '20261207120000_safe_change';
      await writeMigrationSql(root, 'prisma/migrations', migration, sql);
      const adapter = createPrismaMigrationAdapter({ schema: DEFAULT_SCHEMA });
      await expect(assertPendingSafe(adapter, root, migration)).resolves.toEqual([
        { migration, basis: 'sql-scan', reason: null },
      ]);
    });
  }

  const unsafeCases: ReadonlyArray<readonly [string, string]> = [
    ['DROP TABLE', 'DROP TABLE "Legacy";\n'],
    ['DROP COLUMN', 'ALTER TABLE "User" DROP COLUMN "legacy";\n'],
    ['DROP SCHEMA', 'DROP SCHEMA "archive" CASCADE;\n'],
    ['DROP DATABASE', 'DROP DATABASE "legacy_app";\n'],
    ['TRUNCATE', 'TRUNCATE TABLE "AuditLog";\n'],
    ['ALTER COLUMN ... TYPE', 'ALTER TABLE "User" ALTER COLUMN "c" TYPE text;\n'],
    [
      'ALTER COLUMN ... SET DATA TYPE',
      'ALTER TABLE "User" ALTER COLUMN "c" SET DATA TYPE text;\n',
    ],
    [
      'multiline ALTER COLUMN ... SET DATA TYPE',
      'ALTER TABLE "User"\n  ALTER COLUMN "c"\n  SET DATA TYPE text\n  USING "c"::text;\n',
    ],
    ['lowercase destructive SQL', 'drop table if exists "temp_records";\n'],
  ];
  for (const [label, sql] of unsafeCases) {
    test(`rejects unsafe SQL: ${label}`, async () => {
      const root = await tempRoot('prisma-unsafe-sql-');
      const migration = '20261207120000_destructive_change';
      await writeMigrationSql(root, 'prisma/migrations', migration, sql);
      const adapter = createPrismaMigrationAdapter({ schema: DEFAULT_SCHEMA });
      await expect(assertPendingSafe(adapter, root, migration)).rejects.toThrow(
        'requires a maintenance verdict',
      );
    });
  }
});

describe('createPrismaMigrationAdapter Prisma status inspection', () => {
  test('invokes prisma migrate status via bun x --no-install and reports ready on exit 0', async () => {
    const fixture = await createFakePrismaRelease({
      exitCode: 0,
      stdout:
        'Prisma schema loaded from packages/db/prisma/schema.prisma\n\nDatabase schema is up to date!\n',
    });
    const adapter = createPrismaMigrationAdapter({
      schema: 'packages/db/prisma/schema.prisma',
    });
    const status = await adapter.inspect({
      releaseRoot: fixture.root,
      environment: { DATABASE_URL: 'postgresql://127.0.0.1:5432/example_app' },
    });
    expect(status.ready).toBe(true);
    expect(status.pending).toEqual([]);
    expect(status.details).toContain('Database schema is up to date!');
    const args = (await readFile(path.join(fixture.recordDirectory, 'args.txt'), 'utf8'))
      .trim()
      .split('\n');
    expect(args).toEqual([
      'migrate',
      'status',
      '--schema',
      'packages/db/prisma/schema.prisma',
    ]);
  });

  test('extracts contiguous pending migrations and ignores trailing prose', async () => {
    const fixture = await createFakePrismaRelease({
      exitCode: 1,
      stdout:
        '5 migrations found\n\nFollowing migrations have not yet been applied:\n20261207120000_add_users\n  20261207130000_fix-diverged-failed-state\n\nTo apply migrations run prisma migrate dev.\n20261207999999_trailing_prose_not_pending\n',
    });
    const status = await createPrismaMigrationAdapter({ schema: DEFAULT_SCHEMA }).inspect(
      { releaseRoot: fixture.root, environment: {} },
    );
    expect(status.ready).toBe(false);
    expect(status.pending).toEqual([
      '20261207120000_add_users',
      '20261207130000_fix-diverged-failed-state',
    ]);

    const crlfFixture = await createFakePrismaRelease({
      exitCode: 1,
      stdout:
        'Following migration have not yet been applied:\r\n20261207120000_single_pending',
    });
    const crlfStatus = await createPrismaMigrationAdapter({
      schema: DEFAULT_SCHEMA,
    }).inspect({ releaseRoot: crlfFixture.root, environment: {} });
    expect(crlfStatus.ready).toBe(false);
    expect(crlfStatus.pending).toEqual(['20261207120000_single_pending']);
  });

  const unhealthyOutputs: ReadonlyArray<readonly [string, string, string, string?]> = [
    [
      'failed migration section alone',
      'Following migration have failed:\n20261207120000_broken_migration\n',
      'failed migrations',
    ],
    [
      'failed section alongside pending section',
      'Following migrations have failed:\n20261207110000_failed\n\nFollowing migrations have not yet been applied:\n20261207120000_pending\n',
      'failed migrations',
    ],
    [
      'failed migrations on stderr alongside pending stdout',
      'Following migration have not yet been applied:\n20261207120000_pending_entry\n',
      'failed migrations',
      'Error: P3009: migrate found failed migrations in the target database.\n',
    ],
    [
      'modified after applied section',
      'The following migration(s) were modified after they were applied:\n20261207120000_edited\n',
      'modified applied migrations',
    ],
    [
      'missing from local migrations directory',
      'The following migration(s) are applied to the database but missing from the local migrations directory:\n20261207120000_deleted\n',
      'missing local migrations',
    ],
    [
      'diverged history section',
      'Your local migration history and the migrations table from your database are different:\nThe last common migration is: 20261207100000_base\nThe migration have not yet been applied:\n20261207120000_local_only\nThe migrations from the database are not found locally in prisma/migrations:\n20261207120000_remote_only\n',
      'diverged migration history',
    ],
    [
      'explicit diverged notice with migration ID',
      'Migration history has diverged:\n20261207120000_diverged_entry\n',
      'diverged migration history',
    ],
    [
      'timestamped migration ID without pending header',
      'Unexpected status section:\n20261207120000_unclassified\n',
      'Cannot determine pending Prisma migrations',
    ],
    [
      'pending header with blank line before ID',
      'Following migrations have not yet been applied:\n\n20261207120000_detached\n',
      'Cannot determine pending Prisma migrations',
    ],
    [
      'duplicate pending headers',
      'Following migration have not yet been applied:\n20261207120000_a\n\nFollowing migration have not yet been applied:\n20261207130000_b\n',
      'Cannot determine pending Prisma migrations',
    ],
    [
      'duplicate pending migration IDs',
      'Following migrations have not yet been applied:\n20261207120000_dup\n20261207120000_dup\n',
      'duplicate pending migrations',
    ],
  ];
  for (const [label, stdout, expectedError, stderr] of unhealthyOutputs) {
    test(`fails closed on ${label}`, async () => {
      const fixture = await createFakePrismaRelease({ exitCode: 1, stdout, stderr });
      const adapter = createPrismaMigrationAdapter({ schema: DEFAULT_SCHEMA });
      await expect(
        adapter.inspect({ releaseRoot: fixture.root, environment: {} }),
      ).rejects.toThrow(expectedError);
    });
  }
});

describe('createPrismaMigrationAdapter databaseUrlEnv and verdicts', () => {
  test('injects DATABASE_URL from databaseUrlEnv and fails closed when missing or blank', async () => {
    const fixture = await createFakePrismaRelease({
      exitCode: 0,
      stdout: 'Database schema is up to date!\n',
    });
    const adapter = createPrismaMigrationAdapter({
      schema: DEFAULT_SCHEMA,
      databaseUrlEnv: 'PRISMA_MIGRATE_URL',
    });
    const fallbackEnv = { DATABASE_URL: 'postgresql://127.0.0.1:5432/ambient_fallback' };
    await expect(
      adapter.inspect({ releaseRoot: fixture.root, environment: fallbackEnv }),
    ).rejects.toThrow('PRISMA_MIGRATE_URL');
    await expect(
      adapter.inspect({
        releaseRoot: fixture.root,
        environment: { ...fallbackEnv, PRISMA_MIGRATE_URL: '   ' },
      }),
    ).rejects.toThrow('PRISMA_MIGRATE_URL');
    expect(await Bun.file(path.join(fixture.recordDirectory, 'args.txt')).exists()).toBe(
      false,
    );

    const targetUrl = 'postgresql://127.0.0.1:5432/custom_target';
    const status = await adapter.inspect({
      releaseRoot: fixture.root,
      environment: { ...fallbackEnv, PRISMA_MIGRATE_URL: targetUrl },
    });
    expect(status.ready).toBe(true);
    expect(
      await readFile(path.join(fixture.recordDirectory, 'database-url.txt'), 'utf8'),
    ).toBe(targetUrl);
  });

  test('enforces maintenanceVerdicts and compatibilityVerdicts with exact sha256 matching', async () => {
    const root = await tempRoot('prisma-verdicts-');
    const dropMigration = '20261207120000_drop_legacy';
    const dropSql = 'ALTER TABLE "User" DROP COLUMN "legacy";\n';
    await writeMigrationSql(root, 'prisma/migrations', dropMigration, dropSql);

    const maintAdapter = createPrismaMigrationAdapter({
      schema: DEFAULT_SCHEMA,
      maintenanceVerdicts: [
        { migration: dropMigration, sha256: sha256(dropSql), reason: 'Approved drop.' },
      ],
    });
    expect(maintAdapter.safetyPolicy().reviewedMigrations).toEqual([dropMigration]);
    await expect(assertPendingSafe(maintAdapter, root, dropMigration)).resolves.toEqual([
      {
        migration: dropMigration,
        basis: 'maintenance-verdict',
        reason: 'Approved drop.',
      },
    ]);
    await writeMigrationSql(root, 'prisma/migrations', dropMigration, `${dropSql}-- x\n`);
    await expect(assertPendingSafe(maintAdapter, root, dropMigration)).rejects.toThrow(
      'Maintenance-reviewed migration changed',
    );

    const addMigration = '20261207130000_add_nullable';
    const addSql = 'ALTER TABLE "User" ADD COLUMN "nickname" TEXT;\n';
    const addDigest = sha256(addSql);
    await writeMigrationSql(root, 'prisma/migrations', addMigration, addSql);
    const compatAdapter = createPrismaMigrationAdapter({
      schema: DEFAULT_SCHEMA,
      compatibilityVerdicts: [
        {
          migration: addMigration,
          sha256: addDigest,
          compatibility: 'online-compatible',
          reason: 'Nullable column addition.',
        },
      ],
    });
    expect(compatAdapter.safetyPolicy().compatibilityVerdictsRequired).toBe(true);
    await expect(assertPendingSafe(compatAdapter, root, addMigration)).resolves.toEqual([
      {
        migration: addMigration,
        basis: 'compatibility-verdict',
        reason: 'Nullable column addition.',
        compatibility: 'online-compatible',
        sha256: addDigest,
      },
    ]);
    await writeMigrationSql(root, 'prisma/migrations', addMigration, `${addSql}-- x\n`);
    await expect(assertPendingSafe(compatAdapter, root, addMigration)).rejects.toThrow(
      'Compatibility-reviewed migration changed',
    );
    const strictEmpty = createPrismaMigrationAdapter({
      schema: DEFAULT_SCHEMA,
      compatibilityVerdicts: [],
    });
    await expect(assertPendingSafe(strictEmpty, root, addMigration)).rejects.toThrow(
      'Migration compatibility is unknown',
    );
    expect(() =>
      createPrismaMigrationAdapter({
        schema: DEFAULT_SCHEMA,
        maintenanceVerdicts: [
          { migration: addMigration, sha256: addDigest, reason: 'reviewed' },
        ],
        compatibilityVerdicts: [
          {
            migration: addMigration,
            sha256: addDigest,
            compatibility: 'online-compatible',
            reason: 'overlapping',
          },
        ],
      }),
    ).toThrow('Migration has both maintenance and compatibility verdicts');
  });

  test('integrates with assertIncomingMigrationsSafe using derived root and default pattern', async () => {
    const root = await tempRoot('prisma-incoming-');
    await git(root, 'init', '--quiet');
    await writeFile(path.join(root, 'README.md'), 'fixture\n');
    await git(root, 'add', '.');
    await git(root, 'commit', '--quiet', '-m', 'base');
    const previousSha = await git(root, 'rev-parse', 'HEAD');

    const migration = '20261207120000_widen_column';
    const sql = 'ALTER TABLE "User" ALTER COLUMN "role" SET DATA TYPE TEXT;\n';
    await writeMigrationSql(root, 'packages/db/prisma/migrations', migration, sql);
    await git(root, 'add', '.');
    await git(root, 'commit', '--quiet', '-m', 'add migration');
    const sha = await git(root, 'rev-parse', 'HEAD');

    const check = (adapter: ReleaseDatabaseAdapter) =>
      assertIncomingMigrationsSafe({
        adapter,
        repositoryRoot: root,
        sha,
        previousSha,
        announce: () => {},
      });
    const schema = 'packages/db/prisma/schema.prisma';
    await expect(check(createPrismaMigrationAdapter({ schema }))).rejects.toThrow(
      `Migration ${migration} requires a maintenance verdict`,
    );
    await check(
      createPrismaMigrationAdapter({
        schema,
        maintenanceVerdicts: [
          { migration, sha256: sha256(sql), reason: 'Reviewed type change.' },
        ],
      }),
    );
  });
});
