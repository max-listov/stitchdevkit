import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createCommandMigrationAdapter } from '../src/adapters/command-migrations.ts';

/** A release root with an environment: what an adapter is handed since the
 * database it reaches became a property of the deployment rather than of the
 * process running the check. These cases read migration files, so the
 * environment is empty on purpose. */
function inspecting(root: string): {
  releaseRoot: string;
  environment: Record<string, string>;
} {
  return { releaseRoot: root, environment: {} };
}

const tempRoot = temporaryRoots();

function adapterFor(
  maintenanceVerdicts: Array<{
    migration: string;
    sha256: string;
    reason: string;
  }>,
  compatibilityVerdicts?: Array<{
    migration: string;
    sha256: string;
    compatibility: 'online-compatible' | 'maintenance-required';
    reason: string;
  }>,
) {
  return createCommandMigrationAdapter({
    id: 'database',
    status: { executable: 'true', args: [] },
    pendingLinePattern: '^[a-z-]+$',
    migrationsRoot: 'database/migrations',
    migrationFile: 'migration.sql',
    unsafeSqlPattern: 'DROP\\s+COLUMN',
    maintenanceVerdicts,
    ...(compatibilityVerdicts === undefined ? {} : { compatibilityVerdicts }),
  });
}

async function migrationFixture(sql: string) {
  const root = await tempRoot('release-reviewed-migration-');
  const migration = 'reviewed-drop';
  const directory = path.join(root, 'database/migrations', migration);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'migration.sql'), sql);
  return { root, migration };
}

describe('migration maintenance verdicts', () => {
  test('allows only the exact reviewed migration bytes', async () => {
    const sql = 'ALTER TABLE "Record" DROP COLUMN "legacy";\n';
    const { root, migration } = await migrationFixture(sql);
    const adapter = adapterFor([
      {
        migration,
        sha256: createHash('sha256').update(sql).digest('hex'),
        reason: 'Column is unused and the maintenance window is approved.',
      },
    ]);
    const status = { ready: false, pending: [migration], details: migration };

    await expect(adapter.assertSafe(inspecting(root), status)).resolves.toEqual([
      {
        migration,
        basis: 'maintenance-verdict',
        reason: 'Column is unused and the maintenance window is approved.',
      },
    ]);
    await writeFile(
      path.join(root, 'database/migrations', migration, 'migration.sql'),
      `${sql}-- changed\n`,
    );
    await expect(adapter.assertSafe(inspecting(root), status)).rejects.toThrow(
      'Maintenance-reviewed migration changed',
    );
  });

  test('records the sql-scan basis for pattern-clean migrations', async () => {
    const { root, migration } = await migrationFixture(
      'ALTER TABLE "Record" ADD COLUMN "extra" TEXT;\n',
    );
    await expect(
      adapterFor([]).assertSafe(inspecting(root), {
        ready: false,
        pending: [migration],
        details: migration,
      }),
    ).resolves.toEqual([{ migration, basis: 'sql-scan', reason: null }]);
  });

  test('keeps unreviewed destructive SQL fail-closed', async () => {
    const { root, migration } = await migrationFixture(
      'ALTER TABLE "Record" DROP COLUMN "legacy";\n',
    );
    await expect(
      adapterFor([]).assertSafe(inspecting(root), {
        ready: false,
        pending: [migration],
        details: migration,
      }),
    ).rejects.toThrow('requires a maintenance verdict');
  });

  test('rejects duplicate verdicts before release execution', () => {
    const verdict = {
      migration: 'reviewed-drop',
      sha256: 'a'.repeat(64),
      reason: 'Reviewed.',
    };
    expect(() => adapterFor([verdict, verdict])).toThrow(
      'Migration maintenance verdicts contain duplicate names',
    );
  });

  test('strict compatibility mode refuses pattern-clean but unclassified SQL', async () => {
    const { root, migration } = await migrationFixture(
      'ALTER TABLE "Record" ADD COLUMN "extra" TEXT;\n',
    );
    await expect(
      adapterFor([], []).assertSafe(inspecting(root), {
        ready: false,
        pending: [migration],
        details: migration,
      }),
    ).rejects.toThrow('Migration compatibility is unknown');
  });

  test('binds online compatibility to exact bytes', async () => {
    const sql = 'ALTER TABLE "Record" ADD COLUMN "extra" TEXT;\n';
    const { root, migration } = await migrationFixture(sql);
    const sha256 = createHash('sha256').update(sql).digest('hex');
    const adapter = adapterFor(
      [],
      [
        {
          migration,
          sha256,
          compatibility: 'online-compatible',
          reason: 'Expand-only nullable column is compatible with both runtimes.',
        },
      ],
    );
    await expect(
      adapter.assertSafe(inspecting(root), {
        ready: false,
        pending: [migration],
        details: migration,
      }),
    ).resolves.toEqual([
      {
        migration,
        basis: 'compatibility-verdict',
        reason: 'Expand-only nullable column is compatible with both runtimes.',
        compatibility: 'online-compatible',
        sha256,
      },
    ]);
    await writeFile(
      path.join(root, 'database/migrations', migration, 'migration.sql'),
      `${sql}-- changed\n`,
    );
    await expect(
      adapter.assertSafe(inspecting(root), {
        ready: false,
        pending: [migration],
        details: migration,
      }),
    ).rejects.toThrow('Compatibility-reviewed migration changed');
  });

  test('normalizes an exact destructive approval to maintenance in strict mode', async () => {
    const sql = 'ALTER TABLE "Record" DROP COLUMN "legacy";\n';
    const { root, migration } = await migrationFixture(sql);
    const sha256 = createHash('sha256').update(sql).digest('hex');
    const adapter = adapterFor(
      [{ migration, sha256, reason: 'Approved only behind maintenance.' }],
      [],
    );
    await expect(
      adapter.assertSafe(inspecting(root), {
        ready: false,
        pending: [migration],
        details: migration,
      }),
    ).resolves.toEqual([
      {
        migration,
        basis: 'maintenance-verdict',
        reason: 'Approved only behind maintenance.',
        compatibility: 'maintenance-required',
        sha256,
      },
    ]);
  });
});
