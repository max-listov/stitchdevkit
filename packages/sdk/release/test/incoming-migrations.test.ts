import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createCommandMigrationAdapter } from '../src/adapters/command-migrations.ts';
import { assertIncomingMigrationsSafe } from '../src/engine/incoming-migrations.ts';
import { refuseUnsafeIncomingMigrations } from '../src/engine/migration-safety.ts';

const tempRoot = temporaryRoots();

async function git(cwd: string, ...args: string[]) {
  return await requireProcess(['git', ...args], cwd, {
    environmentWith: {
      GIT_AUTHOR_NAME: 'fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
  });
}

function adapter(verdicts: Array<{ migration: string; sha256: string; reason: string }>) {
  return createCommandMigrationAdapter({
    id: 'migrations',
    status: { executable: 'true', args: [] },
    pendingLinePattern: '^pending: (?<migration>.+)$',
    migrationsRoot: 'packages/db/migrations',
    migrationFile: 'migration.sql',
    unsafeSqlPattern: 'DROP TABLE|DROP COLUMN|RENAME TO',
    maintenanceVerdicts: verdicts,
  });
}

async function repositoryWith(migrations: Array<{ name: string; sql: string }>) {
  const root = await tempRoot('devkit-incoming-migrations-');
  await git(root, 'init', '--quiet');
  await writeFile(join(root, 'README.md'), 'fixture\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '--quiet', '-m', 'base');
  const previousSha = await git(root, 'rev-parse', 'HEAD');

  for (const migration of migrations) {
    const directory = join(root, 'packages/db/migrations', migration.name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'migration.sql'), migration.sql);
  }
  await git(root, 'add', '.');
  await git(root, 'commit', '--quiet', '-m', 'migrations');
  const sha = await git(root, 'rev-parse', 'HEAD');
  return { root, previousSha, sha };
}

describe('migrations this release introduces', () => {
  test('refuses destructive SQL with the words production would use', async () => {
    const { root, previousSha, sha } = await repositoryWith([
      {
        name: '20260813120000_drop_session_start_event',
        sql: 'ALTER TYPE "EventType" RENAME TO "EventType_old";\n',
      },
    ]);

    await expect(
      assertIncomingMigrationsSafe({
        adapter: adapter([]),
        repositoryRoot: root,
        sha,
        previousSha,
        announce: () => {},
      }),
    ).rejects.toThrow(
      'Migration 20260813120000_drop_session_start_event requires a maintenance verdict: detected RENAME TO',
    );
  });

  test('a declared verdict ends it, and ordinary SQL never raises it', async () => {
    const { root, previousSha, sha } = await repositoryWith([
      {
        name: '20260813120000_drop_session_start_event',
        sql: 'ALTER TYPE "EventType" RENAME TO "EventType_old";\n',
      },
      {
        name: '20260813130000_add_visit_id',
        sql: 'ALTER TABLE "Event" ADD COLUMN "visitId" TEXT;\n',
      },
    ]);

    await assertIncomingMigrationsSafe({
      adapter: adapter([
        {
          migration: '20260813120000_drop_session_start_event',
          /* Byte-exactness is production's check; this one asks only whether a
           * human reviewed the migration at all. */
          sha256: 'f'.repeat(64),
          reason: 'dead event type, 21 rows, no report reads them',
        },
      ]),
      repositoryRoot: root,
      sha,
      previousSha,
      announce: () => {},
    });
  });

  /*
   * Once an adapter declares compatibility verdicts, production refuses every pending migration
   * without one at preflight — one release attempt per migration. Every one of them is named here.
   */
  test('every incoming migration without a compatibility verdict is named at once', async () => {
    const { root, previousSha, sha } = await repositoryWith([
      { name: '20261007100000_add_a', sql: 'ALTER TABLE "A" ADD COLUMN "a" TEXT;\n' },
      { name: '20261007110000_add_b', sql: 'ALTER TABLE "B" ADD COLUMN "b" TEXT;\n' },
      { name: '20261007120000_add_c', sql: 'ALTER TABLE "C" ADD COLUMN "c" TEXT;\n' },
    ]);
    const declaring = createCommandMigrationAdapter({
      id: 'migrations',
      status: { executable: 'true', args: [] },
      pendingLinePattern: '^pending: (?<migration>.+)$',
      migrationsRoot: 'packages/db/migrations',
      migrationFile: 'migration.sql',
      unsafeSqlPattern: 'DROP TABLE|DROP COLUMN|RENAME TO',
      maintenanceVerdicts: [],
      compatibilityVerdicts: [
        {
          migration: '20261007110000_add_b',
          sha256: 'f'.repeat(64),
          compatibility: 'online-compatible',
          reason: 'adds a nullable column',
        },
      ],
    });
    await expect(
      assertIncomingMigrationsSafe({
        adapter: declaring,
        repositoryRoot: root,
        sha,
        previousSha,
        announce: () => {},
      }),
    ).rejects.toThrow(
      'Migration compatibility is unknown: 20261007100000_add_a, 20261007120000_add_c have no exact-byte compatibility verdict',
    );
    /* Without declared compatibility verdicts ordinary SQL needs none, as before. */
    await assertIncomingMigrationsSafe({
      adapter: adapter([]),
      repositoryRoot: root,
      sha,
      previousSha,
      announce: () => {},
    });
  });

  test('migrations already released are not re-judged', async () => {
    const { root, sha } = await repositoryWith([
      {
        name: '20260101000000_historic_rename',
        sql: 'ALTER TABLE "Old" RENAME TO "New";\n',
      },
    ]);

    /* The release that introduced it is the one running: nothing is incoming,
     * so no retroactive verdict is demanded for a migration applied long ago. */
    await assertIncomingMigrationsSafe({
      adapter: adapter([]),
      repositoryRoot: root,
      sha,
      previousSha: sha,
      announce: () => {},
    });
  });

  test('a first release defers to production, which knows what is pending', async () => {
    const { root, sha } = await repositoryWith([
      { name: '20260101000000_initial', sql: 'DROP TABLE "Legacy";\n' },
    ]);

    await assertIncomingMigrationsSafe({
      adapter: adapter([]),
      repositoryRoot: root,
      sha,
      previousSha: null,
      announce: () => {},
    });
  });

  test('an unnameable previous release is announced, never passed off as clean', async () => {
    const { root, sha } = await repositoryWith([
      { name: '20260101000000_rename', sql: 'ALTER TABLE "Old" RENAME TO "New";\n' },
    ]);
    const announced: string[] = [];

    await assertIncomingMigrationsSafe({
      adapter: adapter([]),
      repositoryRoot: root,
      sha,
      /* A history rewrite or a pruned ref leaves this commit unknown here. */
      previousSha: 'c'.repeat(40),
      announce: (message) => announced.push(message),
    });

    expect(announced).toHaveLength(1);
    expect(announced[0]).toContain('incoming migration scan skipped');
    expect(announced[0]).toContain('production remains the judge');
  });

  test('a release that touches no migration passes without reading any', async () => {
    /* A commit that changes something other than a migration. */
    const { root, previousSha, sha } = await repositoryWith([
      { name: '../../../docs/note', sql: 'not a migration\n' },
    ]);

    await assertIncomingMigrationsSafe({
      adapter: adapter([]),
      repositoryRoot: root,
      sha,
      previousSha,
      announce: () => {
        throw new Error('nothing to announce when the window is simply empty');
      },
    });
  });

  test('a plan with no database impact is not refused for a migration it never applies', async () => {
    const { root, previousSha, sha } = await repositoryWith([
      { name: '20260101000000_rename', sql: 'ALTER TABLE "Old" RENAME TO "New";\n' },
    ]);
    /* The migrate stage skips a sealed plan without database impact; refusing
     * such a release here would refuse what production would have completed. */
    await refuseUnsafeIncomingMigrations({
      database: { adapter: adapter([]), migrate: { executable: 'true', args: [] } },
      databaseImpact: false,
      repositoryRoot: root,
      sha,
      previousSha,
    });
  });
});
