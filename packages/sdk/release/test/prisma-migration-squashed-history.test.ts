import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createPrismaMigrationAdapter,
  PrismaMigrationAdapterInputSchema,
} from '../src/adapters/prisma-migrations.ts';
import { bunApi, defineApp, prisma } from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { ReleaseProjectSchema } from '../src/contract/project-validation.ts';
import { defineManagedApplicationRelease } from '../src/managed-application/managed-application-release.ts';
import { bunApiRole } from '../src/managed-application/role-presets.ts';
import {
  buildReleaseExplain,
  explainReleaseProject,
} from '../src/release/project-explain.ts';
import {
  assertReleasePlan,
  inspectReleasePlan,
} from '../src/release/project-explain-assert.ts';
import { diffReleaseExplain } from '../src/release/project-explain-diff.ts';
import { parseReleaseExplain } from '../src/release/project-explain-schema.ts';
import { runPreDeployChecks } from '../src/runner/pre-deploy-check.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();
const DEFAULT_SCHEMA = 'prisma/schema.prisma';
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const SQUASHED_MIGRATIONS: readonly [string, string, string] = [
  '20251018122444_add_translation_failed_status',
  '20250810083453_init',
  '20250813162756_add_user_locale',
];

const SORTED_SQUASHED_MIGRATIONS = [...SQUASHED_MIGRATIONS].sort();

async function createFakePrismaRelease(options: {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}): Promise<string> {
  const root = await tempRoot('prisma-squashed-');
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
    '[ -f "$fixture_dir/stdout.txt" ] && cat "$fixture_dir/stdout.txt"',
    '[ -f "$fixture_dir/stderr.txt" ] && cat "$fixture_dir/stderr.txt" >&2',
    'exit "$(cat "$fixture_dir/exit-code.txt")"',
    '',
  ].join('\n');
  await writeFile(path.join(binDirectory, 'prisma'), script, { mode: 0o700 });
  return root;
}

function buildDivergedStatus(options: {
  lastCommon?: string;
  pending?: readonly string[];
  unpersisted?: readonly string[];
  pendingHeader?: string;
  unpersistedHeader?: string;
  extraLines?: readonly string[];
  lineEnding?: '\n' | '\r\n';
}): { readonly stdout: string; readonly stderr: string } {
  const eol = options.lineEnding ?? '\n';
  const lastCommon = options.lastCommon ?? '20260812021500_drop_redundant_unique_indexes';
  const pending = options.pending ?? [
    '20261212155200_search_index',
    '20261215110500_member_role',
  ];
  const unpersisted = options.unpersisted ?? SQUASHED_MIGRATIONS;
  const pendingHeader =
    options.pendingHeader ??
    `The migration${pending.length > 1 ? 's' : ''} have not yet been applied:`;
  const unpersistedHeader =
    options.unpersistedHeader ??
    `The migration${unpersisted.length > 1 ? 's' : ''} from the database are not found locally in prisma/migrations:`;
  const stdout = [
    'Loaded Prisma config from prisma.config.ts.',
    '',
    'Prisma schema loaded from prisma/schema.prisma.',
    'Datasource "db": PostgreSQL database "example_app", schema "public" at "127.0.0.1:5432"',
    '',
    '10 migrations found in prisma/migrations',
    '',
  ].join(eol);
  const stderr = [
    'Your local migration history and the migrations table from your database are different:',
    '',
    `The last common migration is: ${lastCommon}`,
    '',
    pendingHeader,
    ...pending,
    '',
    unpersistedHeader,
    ...unpersisted,
    ...(options.extraLines ?? []),
    '',
  ].join(eol);
  return { stdout, stderr };
}

describe('createPrismaMigrationAdapter squashedMigrations configuration', () => {
  test('accepts readonly tuples, exposes a defensive sorted copy in safetyPolicy, and rejects invalid declarations', () => {
    const adapter = createPrismaMigrationAdapter({
      schema: DEFAULT_SCHEMA,
      squashedMigrations: SQUASHED_MIGRATIONS,
    });
    const policy = adapter.safetyPolicy();
    expect(policy.squashedMigrations).toEqual(SORTED_SQUASHED_MIGRATIONS);
    policy.squashedMigrations?.push('20260101000000_mutated');
    expect(adapter.safetyPolicy().squashedMigrations).toEqual(SORTED_SQUASHED_MIGRATIONS);

    expect(
      createPrismaMigrationAdapter({ schema: DEFAULT_SCHEMA }).safetyPolicy()
        .squashedMigrations,
    ).toBeUndefined();

    expect(() =>
      createPrismaMigrationAdapter({ schema: DEFAULT_SCHEMA, squashedMigrations: [] }),
    ).toThrow();
    for (const badId of [
      '',
      'init',
      '2025_short',
      '../escape',
      '20250810083453_bad/id',
    ]) {
      expect(() =>
        createPrismaMigrationAdapter({
          schema: DEFAULT_SCHEMA,
          squashedMigrations: [badId],
        }),
      ).toThrow();
    }
    expect(() =>
      createPrismaMigrationAdapter({
        schema: DEFAULT_SCHEMA,
        squashedMigrations: ['20250810083453_init', '20250810083453_init'],
      }),
    ).toThrow('duplicate');

    const digest = sha256('SELECT 1;\n');
    const maintOverlap = PrismaMigrationAdapterInputSchema.safeParse({
      schema: DEFAULT_SCHEMA,
      squashedMigrations: ['20250810083453_init'],
      maintenanceVerdicts: [
        { migration: '20250810083453_init', sha256: digest, reason: 'overlap' },
      ],
    });
    expect(maintOverlap.success).toBe(false);
    if (!maintOverlap.success) {
      expect(maintOverlap.error.issues.map((i) => i.message).join(' ')).toContain(
        'maintenanceVerdicts',
      );
    }
    const compatOverlap = PrismaMigrationAdapterInputSchema.safeParse({
      schema: DEFAULT_SCHEMA,
      squashedMigrations: ['20250810083453_init'],
      compatibilityVerdicts: [
        {
          migration: '20250810083453_init',
          sha256: digest,
          compatibility: 'online-compatible',
          reason: 'overlap',
        },
      ],
    });
    expect(compatOverlap.success).toBe(false);
    if (!compatOverlap.success) {
      expect(compatOverlap.error.issues.map((i) => i.message).join(' ')).toContain(
        'compatibilityVerdicts',
      );
    }

    /* Runtime database capability guard requires safetyPolicy() on the adapter. */
    const missingPolicyResult = ReleaseProjectSchema.safeParse({
      ...portableProject,
      database: {
        adapter: {
          id: 'broken',
          inspect: async () => ({ ready: true, pending: [], details: '' }),
          assertSafe: async () => [],
        },
        migrate: { executable: 'true', args: [] },
      },
    });
    expect(missingPolicyResult.success).toBe(false);
    if (!missingPolicyResult.success) {
      expect(missingPolicyResult.error.issues.map((i) => i.message).join(' ')).toContain(
        'database capability is invalid',
      );
    }
    expect(
      ReleaseProjectSchema.safeParse({
        ...portableProject,
        database: { adapter, migrate: { executable: 'true', args: [] } },
      }).success,
    ).toBe(true);
  });

  test('defineApp prisma() enforces the same squashedMigrations validation and forwards to the adapter', async () => {
    const digest = sha256('SELECT 1;\n');
    expect(() => prisma({ squashedMigrations: [] })).toThrow();
    expect(() =>
      prisma({
        squashedMigrations: ['20250810083453_init'],
        maintenanceVerdicts: [
          { migration: '20250810083453_init', sha256: digest, reason: 'overlap' },
        ],
      }),
    ).toThrow('maintenanceVerdicts');

    const root = await tempRoot('define-app-squashed-');
    await mkdir(path.join(root, 'apps/api'), { recursive: true });
    await mkdir(path.join(root, 'packages/db/prisma'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'squashed-app',
        workspaces: ['apps/*', 'packages/*'],
        scripts: { check: 'true', test: 'true' },
      }),
    );
    await writeFile(
      path.join(root, 'apps/api/package.json'),
      JSON.stringify({ name: '@app/api', scripts: { build: 'true' } }),
    );
    await writeFile(
      path.join(root, 'packages/db/package.json'),
      JSON.stringify({
        name: '@app/db',
        scripts: { 'db:generate': 'true', 'db:deploy': 'true' },
      }),
    );
    await writeFile(
      path.join(root, 'packages/db/prisma/schema.prisma'),
      'datasource db {}\n',
    );

    const expanded = await expandApp(
      defineApp({
        id: 'squashed-app',
        roles: { api: bunApi({ dir: 'apps/api' }) },
        migrate: prisma({
          dir: 'packages/db',
          squashedMigrations: SQUASHED_MIGRATIONS,
        }),
      }),
      root,
    );
    expect(expanded.project.database?.adapter.safetyPolicy()?.squashedMigrations).toEqual(
      SORTED_SQUASHED_MIGRATIONS,
    );
    const explain = buildReleaseExplain({
      project: expanded.project,
      componentGraph: expanded.componentGraph,
    });
    expect(explain.migrations).toEqual({
      engine: 'prisma',
      root: 'packages/db/prisma/migrations',
      lockFile: 'packages/db/prisma/migrations/migration_lock.toml',
      squashedMigrations: SORTED_SQUASHED_MIGRATIONS,
    });
  });
});

describe('createPrismaMigrationAdapter squashedMigrations status inspection', () => {
  test('returns exact pending list when diverged database-only migrations match declared squashedMigrations', async () => {
    const output = buildDivergedStatus({
      lastCommon: '20260812021500_fix_translation_failed_status',
    });
    const root = await createFakePrismaRelease({ exitCode: 1, ...output });
    const adapter = createPrismaMigrationAdapter({
      schema: DEFAULT_SCHEMA,
      squashedMigrations: SQUASHED_MIGRATIONS,
    });
    const status = await adapter.inspect({ releaseRoot: root, environment: {} });
    expect(status.ready).toBe(false);
    expect(status.pending).toEqual([
      '20261212155200_search_index',
      '20261215110500_member_role',
    ]);

    /* Singular headers, grammar variants, spaces in migrations path, and CRLF all work. */
    const singularOutput = buildDivergedStatus({
      pending: ['20261215110500_single_new'],
      unpersisted: ['20250810083453_init'],
      pendingHeader: 'The migration has not yet been applied:',
      unpersistedHeader:
        'The migration from the database is not found locally in custom dir/prisma/migrations:',
      lineEnding: '\r\n',
    });
    const singularRoot = await createFakePrismaRelease({
      exitCode: 1,
      ...singularOutput,
    });
    const singularAdapter = createPrismaMigrationAdapter({
      schema: DEFAULT_SCHEMA,
      squashedMigrations: ['20250810083453_init'],
    });
    await expect(
      singularAdapter.inspect({ releaseRoot: singularRoot, environment: {} }),
    ).resolves.toMatchObject({
      ready: false,
      pending: ['20261215110500_single_new'],
    });
  });

  test('keeps ordinary non-diverged pending and up-to-date databases working when squashedMigrations is declared', async () => {
    const adapter = createPrismaMigrationAdapter({
      schema: DEFAULT_SCHEMA,
      squashedMigrations: SQUASHED_MIGRATIONS,
    });
    const stagingRoot = await createFakePrismaRelease({
      exitCode: 1,
      stdout: [
        '2 migrations found in prisma/migrations',
        'Following migrations have not yet been applied:',
        '20261215110500_member_role',
        '',
        'To apply migrations in production run prisma migrate deploy.',
        '',
      ].join('\n'),
    });
    await expect(
      adapter.inspect({ releaseRoot: stagingRoot, environment: {} }),
    ).resolves.toMatchObject({
      ready: false,
      pending: ['20261215110500_member_role'],
    });

    const readyRoot = await createFakePrismaRelease({
      exitCode: 0,
      stdout: 'Database schema is up to date!\n',
    });
    await expect(
      adapter.inspect({ releaseRoot: readyRoot, environment: {} }),
    ).resolves.toMatchObject({
      ready: true,
      pending: [],
    });
  });

  test('fails closed with explicit reasons on extra name, missing name, failed migration, and corrupt diverged output', async () => {
    const adapter = createPrismaMigrationAdapter({
      schema: DEFAULT_SCHEMA,
      squashedMigrations: SQUASHED_MIGRATIONS,
    });

    const cases: ReadonlyArray<
      readonly [string, { readonly stdout: string; readonly stderr: string }, RegExp]
    > = [
      [
        'extra unexpected migration in database',
        buildDivergedStatus({
          unpersisted: [...SQUASHED_MIGRATIONS, '20260901000000_unknown_change'],
        }),
        /unexpected in database: 20260901000000_unknown_change/,
      ],
      [
        'missing declared squashed migration from database',
        buildDivergedStatus({
          unpersisted: SQUASHED_MIGRATIONS.slice(1),
        }),
        /missing from database history: 20251018122444_add_translation_failed_status/,
      ],
      [
        'both extra and missing migrations',
        buildDivergedStatus({
          unpersisted: [SQUASHED_MIGRATIONS[0], '20260901000000_extra_one'],
        }),
        /unexpected in database: 20260901000000_extra_one; missing from database history: 20250810083453_init, 20250813162756_add_user_locale/,
      ],
      [
        'failed migration header alongside matching squashed set',
        buildDivergedStatus({
          extraLines: [
            '',
            'Following migration have failed:',
            '20261201000000_broken_change',
          ],
        }),
        /failed migrations/,
      ],
      [
        'P3009 failed migration error alongside matching squashed set',
        buildDivergedStatus({
          extraLines: [
            '',
            'Error: P3009: migrate found failed migrations in the target database.',
          ],
        }),
        /failed migrations/,
      ],
      [
        'modified applied migration alongside matching squashed set',
        buildDivergedStatus({
          extraLines: [
            '',
            'The following migration(s) were modified after they were applied:',
          ],
        }),
        /modified applied migrations/,
      ],
      [
        'schema drift notice alongside matching squashed set',
        buildDivergedStatus({
          extraLines: ['', 'Drift detected: Your database schema is not in sync.'],
        }),
        /schema drift/,
      ],
      [
        'non-P3009 Prisma error alongside matching squashed set',
        buildDivergedStatus({
          extraLines: ['', 'Error: P3015: Could not find the migration file.'],
        }),
        /Prisma error/,
      ],
      [
        'mixed normal pending header alongside diverged history',
        buildDivergedStatus({
          extraLines: [
            '',
            'Following migrations have not yet been applied:',
            '20261215120000_mixed_header',
          ],
        }),
        /diverged migration history/,
      ],
      [
        'extra diverged marker line alongside matching blocks',
        buildDivergedStatus({
          extraLines: ['', 'Migration history has diverged:'],
        }),
        /diverged migration history/,
      ],
      [
        'null last common migration',
        buildDivergedStatus({ lastCommon: 'null' }),
        /without a valid common migration \(null\)/,
      ],
      [
        'empty pending block',
        buildDivergedStatus({ pending: [] }),
        /Cannot determine pending Prisma migrations from diverged status output/,
      ],
      [
        'duplicate pending migration in diverged output',
        buildDivergedStatus({
          pending: ['20261212155200_search_index', '20261212155200_search_index'],
        }),
        /duplicate pending migrations/,
      ],
      [
        'duplicate database-only migration',
        buildDivergedStatus({
          unpersisted: [...SQUASHED_MIGRATIONS, SQUASHED_MIGRATIONS[0]],
        }),
        /duplicate database-only migrations/,
      ],
      [
        'stray migration ID outside blocks',
        buildDivergedStatus({
          extraLines: ['', 'Notice:', '20261215999999_stray_entry'],
        }),
        /unexpected migration entries outside diverged status blocks/,
      ],
      [
        'last common migration overlapping pending list',
        buildDivergedStatus({
          lastCommon: '20261212155200_search_index',
        }),
        /overlapping migration entries in diverged history/,
      ],
      [
        'pending migration overlapping database-only squashed list',
        buildDivergedStatus({
          pending: ['20261212155200_search_index', SQUASHED_MIGRATIONS[0]],
        }),
        /overlapping migration entries in diverged history/,
      ],
    ];

    for (const [label, output, expectedPattern] of cases) {
      const root = await createFakePrismaRelease({ exitCode: 1, ...output });
      await expect(
        adapter.inspect({ releaseRoot: root, environment: {} }),
        label,
      ).rejects.toThrow(expectedPattern);
    }

    /* Without squashedMigrations, the exact same diverged output stays refused. */
    const strictAdapter = createPrismaMigrationAdapter({ schema: DEFAULT_SCHEMA });
    const strictRoot = await createFakePrismaRelease({
      exitCode: 1,
      ...buildDivergedStatus({}),
    });
    await expect(
      strictAdapter.inspect({ releaseRoot: strictRoot, environment: {} }),
    ).rejects.toThrow('diverged migration history');

    /* Defense-in-depth: assertSafe refuses synthetic pending status containing a squashed ID, while admitting real safe pending migrations. */
    await expect(
      adapter.assertSafe(
        { releaseRoot: strictRoot, environment: {} },
        { ready: false, pending: [SQUASHED_MIGRATIONS[0]], details: '' },
      ),
    ).rejects.toThrow('Refusing to apply migration declared in squashedMigrations');
    const safePendingMigration = '20261215110500_add_nullable_tag';
    const safeDir = path.join(strictRoot, 'prisma/migrations', safePendingMigration);
    await mkdir(safeDir, { recursive: true });
    await writeFile(
      path.join(safeDir, 'migration.sql'),
      'ALTER TABLE "Account" ADD COLUMN "tag" TEXT;\n',
    );
    await expect(
      adapter.assertSafe(
        { releaseRoot: strictRoot, environment: {} },
        { ready: false, pending: [safePendingMigration], details: '' },
      ),
    ).resolves.toEqual([
      { migration: safePendingMigration, basis: 'sql-scan', reason: null },
    ]);
  });
});

describe('devkit explain and devkit check surface squashedMigrations before deploy', () => {
  function sampleManagedReleaseWithAdapter(squashedMigrations?: readonly string[]) {
    return defineManagedApplicationRelease({
      application: {
        id: 'example-squashed',
        databaseInputs: ['packages/db/**'],
        scripts: { check: 'check', test: 'test' },
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: { launcher: '/usr/local/bin/bun', user: 'app', group: 'app' },
        roles: [
          bunApiRole({
            id: 'api',
            dir: 'apps/api',
            entrypoint: 'apps/api/dist/index.js',
            portEnvironmentName: 'API_PORT',
            healthPath: '/health',
          }),
        ],
        release: {
          migrations: {
            engine: 'prisma',
            root: 'packages/db/migrations',
            lockFile: 'packages/db/migrations/migration_lock.toml',
          },
        },
      },
      project: {
        branch: 'main',
        stateDirectories: ['logs', 'runtime'],
        productReleaseNotApplicable: 'fixture without product version',
        processActivation: { targetBindingStrategy: 'disruptive' },
        availabilityMeasurementNotApplicable: 'fixture',
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
        commands: { install: { executable: 'bun', args: ['-e', '0'] } },
        database: {
          adapter: createPrismaMigrationAdapter({
            schema: 'packages/db/schema.prisma',
            ...(squashedMigrations ? { squashedMigrations } : {}),
          }),
          migrate: { executable: 'bun', args: ['run', 'db:deploy'] },
        },
      },
    });
  }

  test('explain surfaces squashedMigrations, diff detects changes, and assertReleasePlan verifies them', () => {
    const withoutSquashed = sampleManagedReleaseWithAdapter();
    const withSquashed = sampleManagedReleaseWithAdapter(SQUASHED_MIGRATIONS);

    const explainBefore = buildReleaseExplain({
      project: withoutSquashed.project,
      componentGraph: withoutSquashed.componentGraph,
    });
    const explainAfter = buildReleaseExplain({
      project: withSquashed.project,
      componentGraph: withSquashed.componentGraph,
    });
    expect(explainBefore.migrations?.squashedMigrations).toBeUndefined();
    expect(explainAfter.migrations?.squashedMigrations).toEqual(
      SORTED_SQUASHED_MIGRATIONS,
    );
    expect(
      JSON.parse(
        explainReleaseProject(
          withSquashed.project,
          undefined,
          undefined,
          undefined,
          withSquashed.componentGraph,
        ),
      ).migrations.squashedMigrations,
    ).toEqual(SORTED_SQUASHED_MIGRATIONS);

    const diffAdded = diffReleaseExplain(explainBefore, explainAfter);
    expect(diffAdded.status).toBe('changed');
    expect(diffAdded.changes).toContainEqual({
      section: 'migrations',
      kind: 'added',
      target: 'migrations',
      path: 'migrations.squashedMigrations',
      after: SORTED_SQUASHED_MIGRATIONS,
    });
    const diffRemoved = diffReleaseExplain(explainAfter, explainBefore);
    expect(diffRemoved.status).toBe('changed');
    expect(diffRemoved.changes).toContainEqual({
      section: 'migrations',
      kind: 'removed',
      target: 'migrations',
      path: 'migrations.squashedMigrations',
      before: SORTED_SQUASHED_MIGRATIONS,
    });

    assertReleasePlan(explainBefore, {
      migrations: { engine: 'prisma', squashedMigrations: [] },
    });
    /* Order-independent: passing unsorted SQUASHED_MIGRATIONS matches sorted explain output. */
    assertReleasePlan(explainAfter, {
      migrations: {
        engine: 'prisma',
        root: 'packages/db/migrations',
        squashedMigrations: SQUASHED_MIGRATIONS,
      },
    });
    const mismatch = inspectReleasePlan(explainAfter, {
      migrations: { squashedMigrations: ['20250810083453_init'] },
    });
    expect(mismatch.ok).toBe(false);
    expect(
      mismatch.violations.some((v) => v.path === 'migrations.squashedMigrations'),
    ).toBe(true);

    /* When project.migrations is absent, explain still surfaces squashedMigrations without inventing lockFile and parses through ReleaseExplainReaderSchema. */
    const baseAdapter = createPrismaMigrationAdapter({
      schema: 'packages/db/schema.prisma',
      squashedMigrations: SQUASHED_MIGRATIONS,
    });
    const explainWithoutDeclaredMigrations = buildReleaseExplain({
      project: {
        ...portableProject,
        database: {
          adapter: {
            ...baseAdapter,
            safetyPolicy: () => ({
              ...baseAdapter.safetyPolicy(),
              squashedMigrations: [...SQUASHED_MIGRATIONS],
            }),
          },
          migrate: { executable: 'bun', args: ['run', 'db:deploy'] },
        },
      },
    });
    expect(explainWithoutDeclaredMigrations.migrations).toEqual({
      engine: 'prisma',
      root: 'packages/db/migrations',
      squashedMigrations: SORTED_SQUASHED_MIGRATIONS,
    });
    expect(explainWithoutDeclaredMigrations.migrations?.lockFile).toBeUndefined();
    const parsedWithoutLockFile = parseReleaseExplain(
      JSON.stringify(explainWithoutDeclaredMigrations),
    );
    expect(parsedWithoutLockFile.migrations?.squashedMigrations).toEqual(
      SORTED_SQUASHED_MIGRATIONS,
    );
    expect(parsedWithoutLockFile.migrations?.lockFile).toBeUndefined();
    expect(
      diffReleaseExplain(
        explainWithoutDeclaredMigrations,
        explainWithoutDeclaredMigrations,
      ).status,
    ).toBe('unchanged');
    assertReleasePlan(explainWithoutDeclaredMigrations, {
      migrations: {
        engine: 'prisma',
        root: 'packages/db/migrations',
        squashedMigrations: SQUASHED_MIGRATIONS,
      },
    });

    /* Custom adapter returning duplicate squashedMigrations fails closed in buildReleaseExplain. */
    expect(() =>
      buildReleaseExplain({
        project: {
          ...portableProject,
          database: {
            adapter: {
              ...baseAdapter,
              safetyPolicy: () => ({
                ...baseAdapter.safetyPolicy(),
                squashedMigrations: [SQUASHED_MIGRATIONS[0], SQUASHED_MIGRATIONS[0]],
              }),
            },
            migrate: { executable: 'bun', args: ['run', 'db:deploy'] },
          },
        },
      }),
    ).toThrow('squashed-migrations-invalid');
  });

  test('devkit check announces declared squashedMigrations and refuses when any declared entry exists locally', async () => {
    const root = await tempRoot('pre-deploy-squashed-');
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await writeFile(path.join(root, 'scripts/runner.ts'), "console.log('runner');\n");
    const adapter = createPrismaMigrationAdapter({
      schema: DEFAULT_SCHEMA,
      squashedMigrations: SQUASHED_MIGRATIONS,
    });
    const config = defineReleaseDeployConfig({
      project: {
        ...portableProject,
        database: {
          adapter,
          migrate: { executable: 'true', args: [] },
        },
      },
      projectRoot: root,
      artifactRoot: path.join(root, '.release-artifacts'),
      runnerEntrypoint: path.join(root, 'scripts/runner.ts'),
    });

    const lines: string[] = [];
    /* Custom adapter returning unsorted squashedMigrations is still announced in sorted order. */
    const unsortedAdapterConfig = defineReleaseDeployConfig({
      project: {
        ...portableProject,
        database: {
          adapter: {
            ...adapter,
            safetyPolicy: () => ({
              ...adapter.safetyPolicy(),
              squashedMigrations: [...SQUASHED_MIGRATIONS],
            }),
          },
          migrate: { executable: 'true', args: [] },
        },
      },
      projectRoot: root,
      artifactRoot: path.join(root, '.release-artifacts'),
      runnerEntrypoint: path.join(root, 'scripts/runner.ts'),
    });
    await runPreDeployChecks(unsortedAdapterConfig, (line) => lines.push(line));
    expect(lines).toContain(
      `→ declared squashed migrations (${SORTED_SQUASHED_MIGRATIONS.length}): ${SORTED_SQUASHED_MIGRATIONS.join(', ')}`,
    );

    /* If a declared squashed migration still exists locally, check refuses before announcing it as admitted. */
    const staleDir = path.join(root, 'prisma/migrations', SQUASHED_MIGRATIONS[1]);
    await mkdir(staleDir, { recursive: true });
    await writeFile(path.join(staleDir, 'migration.sql'), 'SELECT 1;\n');
    const refusedLines: string[] = [];
    await expect(
      runPreDeployChecks(config, (line) => refusedLines.push(line)),
    ).rejects.toThrow('squashed-migrations-exist-locally');
    expect(
      refusedLines.some((line) => line.includes('declared squashed migrations')),
    ).toBe(false);

    /* Dangling symlink at migrationsRoot/<squashedId> is also caught via lstatOrNull. */
    await rm(staleDir, { recursive: true, force: true });
    await symlink(path.join(root, 'missing-migration-target'), staleDir);
    await expect(runPreDeployChecks(config, () => {})).rejects.toThrow(
      'squashed-migrations-exist-locally',
    );
    await rm(staleDir, { force: true });

    /* Custom adapter returning an unsafe path segment or duplicate names fails closed. */
    const unsafeConfig = defineReleaseDeployConfig({
      project: {
        ...portableProject,
        database: {
          adapter: {
            ...adapter,
            safetyPolicy: () => ({
              ...adapter.safetyPolicy(),
              squashedMigrations: ['../outside'],
            }),
          },
          migrate: { executable: 'true', args: [] },
        },
      },
      projectRoot: root,
      artifactRoot: path.join(root, '.release-artifacts'),
      runnerEntrypoint: path.join(root, 'scripts/runner.ts'),
    });
    await expect(runPreDeployChecks(unsafeConfig, () => {})).rejects.toThrow(
      'squashed-migrations-invalid',
    );

    const duplicateConfig = defineReleaseDeployConfig({
      project: {
        ...portableProject,
        database: {
          adapter: {
            ...adapter,
            safetyPolicy: () => ({
              ...adapter.safetyPolicy(),
              squashedMigrations: [SQUASHED_MIGRATIONS[0], SQUASHED_MIGRATIONS[0]],
            }),
          },
          migrate: { executable: 'true', args: [] },
        },
      },
      projectRoot: root,
      artifactRoot: path.join(root, '.release-artifacts'),
      runnerEntrypoint: path.join(root, 'scripts/runner.ts'),
    });
    await expect(runPreDeployChecks(duplicateConfig, () => {})).rejects.toThrow(
      'squashed-migrations-invalid',
    );
  });
});
