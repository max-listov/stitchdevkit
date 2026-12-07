import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createCommandMigrationAdapter } from '../src/adapters/command-migrations.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { ProductionRuntimeManifestDeclarationSchema } from '../src/contract/runtime-manifest.ts';
import { runPreDeployChecks } from '../src/runner/pre-deploy-check.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();

/*
 * A deploy refused a runtime program it could not package and migrations without a verdict only
 * after its tag reached origin, so each fix shipped under the next number. `release:check` packages
 * the same program and judges the same migrations first.
 */
async function project(runner: string, version = '2026.10.08.1') {
  const root = await tempRoot('pre-deploy-check-');
  await git(root, 'init', '--quiet', '-b', 'main');
  await git(root, 'config', 'user.email', 'release@example.invalid');
  await git(root, 'config', 'user.name', 'Release');
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  await writeFile(path.join(root, 'scripts/runner.ts'), runner);
  await writeFile(path.join(root, 'README.md'), 'fixture\n');
  /* The lockfile the candidate's identity names, committed as a project commits it. */
  await writeFile(path.join(root, 'bun.lock'), 'lock\n');
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      version,
      release: {
        kind: 'patch',
        audience: ['fleet operators'],
        migration: 'No migration.',
      },
    }),
  );
  await writeFile(
    path.join(root, 'CHANGELOG.md'),
    '## 2026.10.08.1\n\nServe the fixture application.\n\n- Serve the fixture application.\n',
  );
  await git(root, 'add', '--all');
  await git(root, 'commit', '--quiet', '-m', 'released');
  await git(root, 'tag', 'v2026.10.07.1');
  const migration = path.join(root, 'database/migrations/20261007120000_add_a');
  await mkdir(migration, { recursive: true });
  await writeFile(
    path.join(migration, 'migration.sql'),
    'ALTER TABLE "A" ADD COLUMN "a" TEXT;\n',
  );
  await git(root, 'add', '--all');
  await git(root, 'commit', '--quiet', '-m', 'adds a migration');
  return defineReleaseDeployConfig({
    project: {
      ...portableProject,
      database: {
        migrate: { executable: 'true', args: [] },
        adapter: createCommandMigrationAdapter({
          id: 'migration-command',
          status: { executable: 'true', args: [] },
          pendingLinePattern: '^[a-z0-9_-]+$',
          migrationsRoot: 'database/migrations',
          migrationFile: 'migration.sql',
          unsafeSqlPattern: 'DROP TABLE',
          compatibilityVerdicts: [],
        }),
      },
      productRelease: {
        unit: {
          id: 'fixture-app',
          kind: 'application',
          manifest: 'package.json',
          tagPrefix: 'v',
          changelog: 'CHANGELOG.md',
          shippingPaths: ['scripts'],
          targets: ['fixture-app'],
          members: [],
          versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
        },
        registryFile: path.join(root, 'registry.json'),
        target: 'fixture-app',
      },
    },
    projectRoot: root,
    artifactRoot: path.join(root, '.release-artifacts'),
    runnerEntrypoint: path.join(root, 'scripts/runner.ts'),
  });
}

test('a release program that cannot be packaged is refused by the check', async () => {
  const config = await project(
    "import { missing } from './not-there';\nconsole.log(missing);\n",
  );
  await expect(runPreDeployChecks(config, () => {})).rejects.toThrow();
});

test('a migration since the last release tag without a verdict is named by the check', async () => {
  const config = await project("console.log('runner');\n");
  const lines: string[] = [];
  await expect(runPreDeployChecks(config, (line) => lines.push(line))).rejects.toThrow(
    'Migration compatibility is unknown: 20261007120000_add_a has no exact-byte compatibility verdict',
  );
  expect(lines).toContain('✓ the release program packages as a deploy packages it');
});

test('a product version the strategy does not read, or one without release notes, is named by the check', async () => {
  const lines: string[] = [];
  await expect(
    runPreDeployChecks(await project("console.log('runner');\n", '1.0.0'), () => {}),
  ).rejects.toThrow();
  await expect(
    runPreDeployChecks(
      await project("console.log('runner');\n", '2026.10.09.1'),
      () => {},
    ),
  ).rejects.toThrow('product-notes-missing-or-ambiguous: 2026.10.09.1');
  /* The control: the version with notes passes this step and reaches the migration judgement. */
  await expect(
    runPreDeployChecks(await project("console.log('runner');\n"), (line) =>
      lines.push(line),
    ),
  ).rejects.toThrow('Migration compatibility is unknown');
  expect(lines).toContain(
    '✓ the product version 2026.10.08.1 is one its strategy reads, and its release notes exist',
  );
});

test('a named version whose delivery changed since its tag warns offline when superseded notes are carriable and refuses when they are not', async () => {
  const config = await project("console.log('runner');\n");
  const root = config.projectRoot;
  /* 2026.10.08.1 is named: its tag stands on the commit, and the runner changed since. */
  await git(root, 'tag', 'v2026.10.08.1');
  await writeFile(path.join(root, 'scripts/runner.ts'), "console.log('runner two');\n");
  /* Offline check cannot query the target deployment: carriable superseded notes warn instead of blocking devkit-verify on a post-failure fix commit. */
  const warned: string[] = [];
  await runPreDeployChecks(config, (line) => warned.push(line));
  expect(warned).toContain(
    '⚠ the product version 2026.10.08.1 is named and "## Unreleased" has no notes yet: deploy will carry notes from 2026.10.08.1 only if the target deployment proves 2026.10.08.1 failed and never served; otherwise add notes under "## Unreleased"',
  );
  /* Negative controls: a stub, placeholder or missing superseded section cannot be carried and is still refused offline. */
  for (const uncarriable of [
    '## 2026.10.08.1 — 2026-10-08\n\nPublish selected components: backend.\n',
    '## 2026.10.08.1 — 2026-10-08\n\n- TODO\n',
    '# Changelog\n\n## 2026.10.07.1 — 2026-10-07\n\n- Older.\n',
  ]) {
    await writeFile(path.join(root, 'CHANGELOG.md'), uncarriable);
    await expect(runPreDeployChecks(config, () => {})).rejects.toThrow(
      'product-notes-missing-or-ambiguous: the version after 2026.10.08.1 — "## Unreleased" has no notes for the delivery changed since 2026.10.08.1 (v2026.10.08.1 ',
    );
  }
  await writeFile(
    path.join(root, 'CHANGELOG.md'),
    '## 2026.10.08.1\n\nServe the fixture application.\n\n- Serve the fixture application.\n',
  );
  /* A new file the delivery will carry counts as a change before it is committed. */
  await writeFile(path.join(root, 'scripts/runner.ts'), "console.log('runner');\n");
  const tagged: string[] = [];
  await runPreDeployChecks(config, (line) => tagged.push(line));
  expect(tagged).toContain(
    "✓ the product version 2026.10.08.1 is named and the delivery is its tag's; its notes are in the tagged commit",
  );
  await writeFile(path.join(root, 'scripts/new.ts'), "console.log('new');\n");
  const untrackedWarned: string[] = [];
  await runPreDeployChecks(config, (line) => untrackedWarned.push(line));
  expect(untrackedWarned).toContain(
    '⚠ the product version 2026.10.08.1 is named and "## Unreleased" has no notes yet: deploy will carry notes from 2026.10.08.1 only if the target deployment proves 2026.10.08.1 failed and never served; otherwise add notes under "## Unreleased"',
  );
  await writeFile(
    path.join(root, 'CHANGELOG.md'),
    '## 2026.10.08.1\n\nPublish selected components: backend.\n',
  );
  await expect(runPreDeployChecks(config, () => {})).rejects.toThrow(
    'product-notes-missing-or-ambiguous: the version after 2026.10.08.1',
  );
  await writeFile(path.join(root, 'scripts/runner.ts'), "console.log('runner two');\n");
  /* Negative control: bullet-only Unreleased notes under default summaryPolicy are refused before tagging. */
  await writeFile(
    path.join(root, 'CHANGELOG.md'),
    '## Unreleased\n\n- The runner says two.\n\n## 2026.10.08.1\n\nServe the fixture application.\n\n- Serve the fixture application.\n',
  );
  await expect(runPreDeployChecks(config, () => {})).rejects.toThrow(
    'release-content-summary-missing',
  );
  /* The control: the next notes under Unreleased with a summary pass (the migration is older than this tag). */
  await writeFile(
    path.join(root, 'CHANGELOG.md'),
    '## Unreleased\n\nUpdate the runner greeting output.\n\n- The runner says two.\n\n## 2026.10.08.1\n\nServe the fixture application.\n\n- Serve the fixture application.\n',
  );
  const lines: string[] = [];
  await runPreDeployChecks(config, (line) => lines.push(line));
  expect(lines).toContain(
    '✓ the product version 2026.10.08.1 is named. The next version\'s notes exist under "## Unreleased"',
  );
});

/*
 * A process that declares no stop window is killed 1.6 s after its signal, and the journal reads the
 * kill as an abnormal exit. The check says so for each such process and lets the release go on.
 */
test('a PM2 process without a stop window is named with the default it will get, and one that declares it is not', async () => {
  const baseConfig = await project("console.log('runner');\n");
  const config = {
    ...baseConfig,
    project: {
      ...baseConfig.project,
      processes: baseConfig.project.processes.map((proc) => ({
        ...proc,
        runtimeStatePaths: proc.outputs.includes('services/web/.next')
          ? [...proc.runtimeStatePaths, 'services/web/.next/server/route-cache']
          : proc.runtimeStatePaths,
      })),
    },
  };
  const warned: string[] = [];
  await expect(runPreDeployChecks(config, (line) => warned.push(line))).rejects.toThrow(
    'Migration compatibility is unknown',
  );
  expect(warned.filter((line) => line.startsWith('⚠'))).toEqual([
    '⚠ example-api declares no stopTimeoutMs: PM2 kills it 1600 ms after the stop signal; declare the window it needs to drain',
    '⚠ example-web declares no stopTimeoutMs: PM2 kills it 1600 ms after the stop signal; declare the window it needs to drain',
  ]);
  /* The control: the processes that state their window are not named. */
  const declared: string[] = [];
  const stated = {
    ...config,
    project: {
      ...config.project,
      processes: config.project.processes.map((process) => ({
        ...process,
        stopTimeoutMs: 100_000,
      })),
    },
  };
  await expect(runPreDeployChecks(stated, (line) => declared.push(line))).rejects.toThrow(
    'Migration compatibility is unknown',
  );
  expect(declared.filter((line) => line.startsWith('⚠'))).toEqual([]);
});

test('a runtime-manifest project without productRelease warns unless productReleaseNotApplicable is declared, and non-package.json application manifests are refused', async () => {
  const base = await project("console.log('runner');\n");
  const root = base.projectRoot;
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/fixture' },
      domain: {
        placement: {
          ports: { notApplicable: 'fixture test' },
          routes: { notApplicable: 'fixture test' },
        },
      },
    }),
  );
  const runtimeManifest = ProductionRuntimeManifestDeclarationSchema.parse({
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
    targets: [
      {
        kind: 'pm2',
        id: 'api',
        processName: 'example-api',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 128, cpuPercent: 50 },
      },
    ],
    routes: [],
  });
  const quietProcesses = base.project.processes.map((proc) => ({
    ...proc,
    stopTimeoutMs: 100_000,
    runtimeStatePaths: proc.outputs.includes('services/web/.next')
      ? [...proc.runtimeStatePaths, 'services/web/.next/server/route-cache']
      : proc.runtimeStatePaths,
  }));

  /* Missing productRelease warns. */
  const missingWarnings: string[] = [];
  await runPreDeployChecks(
    {
      ...base,
      project: {
        ...base.project,
        database: undefined,
        productRelease: undefined,
        runtimeManifest,
        processes: quietProcesses,
      },
    },
    (line) => missingWarnings.push(line),
  );
  expect(
    missingWarnings.some((line) => line.includes('declares no productRelease')),
  ).toBe(true);

  /* Explicit productReleaseNotApplicable suppresses the warning and records the reason. */
  const optOutLines: string[] = [];
  await runPreDeployChecks(
    {
      ...base,
      project: {
        ...base.project,
        database: undefined,
        productRelease: undefined,
        productReleaseNotApplicable: 'Internal test stand without product versions',
        runtimeManifest,
        processes: quietProcesses,
      },
    },
    (line) => optOutLines.push(line),
  );
  expect(optOutLines.filter((line) => line.startsWith('⚠'))).toEqual([]);
  expect(optOutLines).toContain(
    '✓ productRelease omitted by declaration: Internal test stand without product versions',
  );

  /* Declaring both productRelease and productReleaseNotApplicable is refused. */
  expect(() =>
    defineReleaseProject({
      ...base.project,
      productReleaseNotApplicable: 'Contradiction',
    }),
  ).toThrow('productReleaseNotApplicable cannot be declared alongside productRelease');

  /* Non-package.json application manifests are refused at declaration time. */
  expect(() =>
    defineReleaseProject({
      ...base.project,
      productRelease: base.project.productRelease
        ? {
            ...base.project.productRelease,
            unit: {
              ...base.project.productRelease.unit,
              manifest: 'release.json',
            },
          }
        : undefined,
    }),
  ).toThrow('application release units must declare package.json as manifest');
});
