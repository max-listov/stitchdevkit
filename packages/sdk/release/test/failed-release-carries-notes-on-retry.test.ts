import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import {
  normalizeDeclaredRuntimeManifest,
  ProductionRuntimeManifestDeclarationSchema,
} from '../src/contract/runtime-manifest.ts';
import { prepareDeploymentCandidate } from '../src/deployment/candidate.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { ComponentGraphSchema } from '../src/plan/component-plan.ts';
import type { ProductReleaseDeclaration } from '../src/product/product-release-contract.ts';
import { initializeProductReleaseRegistry } from '../src/product/product-release-registry.ts';
import { ReleaseProgressEventSchema } from '../src/progress/progress-contract.ts';
import { defaultReleaseProgressFile } from '../src/progress/progress-location.ts';
import { deployProject, prewarmProject } from '../src/runner/auto-deploy.ts';
import { runPreDeployChecks } from '../src/runner/pre-deploy-check.ts';
import { rollbackProject } from '../src/transports/rollback.ts';
import { attestGate, declareGate } from './fixtures/attested-gate.ts';
import { bundledEngine } from './fixtures/loopback-engine.ts';
import {
  createLoopbackDeployFixture,
  type LoopbackDeployFixture,
} from './fixtures/loopback-host.ts';

/** Configures a calendar loopback fixture with toggleable preflight and migrate failures. */
async function configureRetryFixture(host: LoopbackDeployFixture) {
  const manifest = path.join(host.projectRoot, 'package.json');
  const text = await readFile(manifest, 'utf8');
  await writeFile(
    manifest,
    text.replace(
      '"private": true,',
      '"private": true, "version": "2026.09.24.1", "release": { "kind": "patch", "audience": [], "migration": "" },',
    ),
  );
  await writeFile(
    path.join(host.projectRoot, 'CHANGELOG.md'),
    '# Changelog\n\n## 2026.09.24.1 — 2026-09-24\n\nInitial calendar fixture delivery.\n\n- Initial calendar fixture delivery.\n',
  );
  await writeFile(
    path.join(host.projectRoot, '.passport.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        identity: { repositoryId: 'owner/loopback-fixture' },
        domain: {
          placement: {
            ports: { notApplicable: 'loopback fixture' },
            routes: { notApplicable: 'loopback fixture' },
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  const runtimeManifest = normalizeDeclaredRuntimeManifest(
    ProductionRuntimeManifestDeclarationSchema.parse({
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
          kind: 'systemd',
          id: 'api',
          unit: 'service-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 128, cpuPercent: 50 },
        },
      ],
      routes: [],
    }),
    host.config.project.id,
  );
  /* The registry is the one the node answers for the deployment. */
  const { registryFile } = host;
  await mkdir(path.dirname(registryFile), { recursive: true });
  await initializeProductReleaseRegistry(registryFile);
  const declaration: ProductReleaseDeclaration = {
    registryFile,
    target: 'loopback',
    unit: {
      id: 'loopback',
      kind: 'application',
      manifest: 'package.json',
      tagPrefix: 'v',
      changelog: 'CHANGELOG.md',
      shippingPaths: ['scripts', 'migrations', 'bun.lock'],
      targets: ['loopback'],
      members: [],
      versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
    },
  };
  const projectFile = path.join(host.projectRoot, 'scripts/project.ts');
  const projectSource = await readFile(projectFile, 'utf8');
  await writeFile(
    projectFile,
    `${projectSource.replace('export const project =', 'const originalProject =')}
import { existsSync } from 'node:fs';
import nodePath from 'node:path';

export const project = defineReleaseProject({
  ...originalProject,
  processSupervisor: {
    ...originalProject.processSupervisor,
    runtimeBindings: {
      kind: 'systemd',
      processes: { 'service-api': { unit: 'service-api.service' } },
    },
  },
  runtimeManifest: ${JSON.stringify(runtimeManifest)},
  productRelease: ${JSON.stringify({ ...declaration, registryFile: undefined })},
  hostRequirements: [
    {
      id: 'fixture-preflight',
      requirement: 'required',
      remediation: 'remove scripts/fail-preflight',
      check: async ({ releaseRoot }) => {
        if (existsSync(nodePath.join(releaseRoot, 'scripts/fail-preflight'))) {
          throw new Error('fixture-preflight-failed');
        }
      },
    },
  ],
  database: {
    ordering: 'migrate-before-build',
    migrate: {
      executable: 'sh',
      args: ['-c', 'test ! -f migrations/fail-migrate || exit 127'],
    },
    adapter: {
      id: 'fixture-db',
      inspect: async () => ({ ready: true, pending: [], details: 'clean' }),
      assertSafe: async () => [],
      safetyPolicy: () => ({
        migrationsRoot: 'migrations',
        migrationFile: 'migration.sql',
        unsafeSqlPattern: 'DROP TABLE',
        reviewedMigrations: [],
      }),
    },
  },
});
`,
  );
  const graph = ComponentGraphSchema.parse({
    schemaVersion: 2,
    universalProbes: ['service-ready'],
    databaseInputs: ['migrations/**'],
    components: [
      {
        id: 'backend',
        inputs: ['**'],
        dependencies: [],
        gates: ['service-gate'],
        builds: ['service-build'],
        outputs: ['build-output'],
        processes: ['service-api'],
        probes: [],
      },
    ],
  });
  host.config.componentGraph = graph;

  /* Load the project module so direct API calls and CLI share one project declaration. */
  const cliFile = path.join(host.root, 'retry-deploy-cli.ts');
  const sdk = await bundledEngine();
  await writeFile(
    cliFile,
    `import { defineReleaseDeployConfig, runReleaseProjectCommand } from ${JSON.stringify(sdk)};
import { project } from ${JSON.stringify(projectFile)};
const releaseDeployConfig = defineReleaseDeployConfig({ ...${JSON.stringify(host.config)}, project });
await runReleaseProjectCommand({ declaration: { releaseDeployConfig }, projectRoot: releaseDeployConfig.projectRoot, node: { targetRoot: ${JSON.stringify(host.nodeRoot)} }, args: ['deploy', ...Bun.argv.slice(2)] });
`,
  );

  const runCli = (...args: string[]) =>
    runProcess([process.execPath, cliFile, ...args], host.projectRoot, {
      timeoutMs: 180_000,
      environmentWith: {
        HOME: host.root,
        XDG_CONFIG_HOME: path.join(host.root, 'config'),
        PATH: [path.dirname(host.executables.ssh), Bun.env.PATH].join(path.delimiter),
      },
    });

  const liveConfig = () =>
    defineReleaseDeployConfig({
      ...host.config,
      project: {
        ...host.config.project,
        runtimeManifest,
        productRelease: declaration,
        database: {
          ordering: 'migrate-before-build',
          migrate: {
            executable: 'sh',
            args: ['-c', 'test ! -f migrations/fail-migrate || exit 127'],
          },
          adapter: {
            id: 'fixture-db',
            inspect: async () => ({ ready: true, pending: [], details: 'clean' }),
            assertSafe: async () => [],
            safetyPolicy: () => ({
              migrationsRoot: 'migrations',
              migrationFile: 'migration.sql',
              unsafeSqlPattern: 'DROP TABLE',
              reviewedMigrations: [],
            }),
          },
        },
      },
      componentGraph: graph,
    });

  return { registryFile, runCli, liveConfig };
}

describe('end-to-end failed release retry carries notes automatically', () => {
  test('migrate failure -> fix without CHANGELOG edit -> preflight failure -> fix without CHANGELOG edit -> verified deploy, plus post-rollback refusal', async () => {
    const host = await createLoopbackDeployFixture({
      supervisedProcesses: true,
      observed: true,
    });
    const { registryFile, runCli, liveConfig } = await configureRetryFixture(host);
    await declareGate(host.projectRoot);
    await mkdir(path.join(host.projectRoot, 'migrations'), { recursive: true });
    await writeFile(path.join(host.projectRoot, 'migrations/.keep'), 'ok\n');
    await git(host.projectRoot, 'add', '.');
    await git(host.projectRoot, 'commit', '--quiet', '-m', 'Declare calendar fixture');
    await attestGate(host.projectRoot);

    /* Baseline .1 deploy succeeds and serves on the loopback node. */
    const initial = await runCli('--local', '--json');
    if (initial.exitCode !== 0) throw new Error(initial.stdout + initial.stderr);
    const v1Sha = await git(host.projectRoot, 'rev-parse', 'HEAD');

    /* Commit a feature + Unreleased notes with BOTH migrate and preflight failure markers. */
    const featureNote = '- Deliver automated invoice sync across worker queues.';
    await writeFile(
      path.join(host.projectRoot, 'CHANGELOG.md'),
      `# Changelog\n\n## Unreleased\n\nAutomated invoice sync across worker queues.\n\n${featureNote}\n\n## 2026.09.24.1 — 2026-09-24\n\nInitial calendar fixture delivery.\n\n- Initial calendar fixture delivery.\n`,
    );
    await writeFile(path.join(host.projectRoot, 'scripts/fail-preflight'), 'fail\n');
    await writeFile(path.join(host.projectRoot, 'migrations/fail-migrate'), 'fail\n');
    await git(host.projectRoot, 'add', '.');
    await git(host.projectRoot, 'commit', '--quiet', '-m', 'feat: invoice sync');
    await attestGate(host.projectRoot);

    /* Attempt 1 (--local via runReleaseProjectCommand): migrate-before-build fails at migrate (exit 127, no registry entry). */
    const attempt1 = await runCli('--local', '--json');
    expect(attempt1.exitCode).not.toBe(0);
    const v2 = JSON.parse(
      await readFile(path.join(host.projectRoot, 'package.json'), 'utf8'),
    ).version;
    const v2Sha = await git(host.projectRoot, 'rev-parse', 'HEAD');
    expect(v2).not.toBe('2026.09.24.1');
    const attemptsDir = path.join(host.runtimeRoot, 'state', 'runtime', 'attempts');
    const v2AttemptFiles = (await readdir(attemptsDir)).filter(
      (name) => name.startsWith(`${v2Sha}-`) && name.endsWith('.json'),
    );
    expect(v2AttemptFiles).toHaveLength(1);
    const v2Attempts = await Promise.all(
      v2AttemptFiles.map(async (name) =>
        ReleaseAttemptSchema.parse(
          JSON.parse(await readFile(path.join(attemptsDir, name), 'utf8')),
        ),
      ),
    );
    expect(v2Attempts[0]).toMatchObject({
      sha: v2Sha,
      command: 'auto',
      status: 'failed',
      stage: 'migrate',
    });
    expect(v2Attempts[0]?.failureDetail ?? '').toContain('Command failed (127)');
    const registryAfterV2 = JSON.parse(await readFile(registryFile, 'utf8'));
    expect(
      registryAfterV2.publications.some(
        (entry: { release: { version: string } }) => entry.release.version === v2,
      ),
    ).toBe(false);
    const changelogAfter1 = await readFile(
      path.join(host.projectRoot, 'CHANGELOG.md'),
      'utf8',
    );
    expect(changelogAfter1).not.toContain('## Unreleased');
    expect(changelogAfter1).toContain(`## ${v2}`);
    expect(changelogAfter1).toContain(featureNote);

    /* Fix 1: remove migrate failure marker WITHOUT editing CHANGELOG.md! */
    await rm(path.join(host.projectRoot, 'migrations/fail-migrate'));
    await git(host.projectRoot, 'add', '-A');
    await git(host.projectRoot, 'commit', '--quiet', '-m', 'fix: migrate command');
    const checkLines: string[] = [];
    await runPreDeployChecks(liveConfig(), (line) => checkLines.push(line));
    expect(
      checkLines.some((line) => line.startsWith(`⚠ the product version ${v2}`)),
    ).toBe(true);
    await attestGate(host.projectRoot);

    /* Attempt 2 (--direct over loopback SSH): prepareDeploymentCandidate carries v2 -> v3, prewarm rehearses, deploy fails at preflight. */
    const preparedV3 = await prepareDeploymentCandidate(
      liveConfig(),
      { mode: 'direct', forceFull: false, dirty: false },
      host.executables,
    );
    expect(preparedV3).toMatchObject({
      status: 'bumped',
      carriedNotesFrom: v2,
    });
    const v3 = preparedV3.version;
    const changelogAfterPrepare3 = await readFile(
      path.join(host.projectRoot, 'CHANGELOG.md'),
      'utf8',
    );
    expect(changelogAfterPrepare3).toContain(`## ${v3}`);
    expect(changelogAfterPrepare3).toContain(featureNote);
    expect(changelogAfterPrepare3).not.toContain(`## ${v2}`);

    /* Rehearse with prewarmProject (writes a rehearsed attempt for v3) before preflight fails. */
    await prewarmProject(liveConfig(), { forceFull: false }, host.executables);
    await expect(
      deployProject(
        liveConfig(),
        {
          mode: 'direct',
          forceFull: false,
          dirty: false,
          repairHistory: false,
          json: false,
          expectedSourceSha: preparedV3.sha,
        },
        host.executables,
      ),
    ).rejects.toThrow();

    const attemptFilesV3 = (await readdir(attemptsDir)).filter(
      (name) => name.startsWith(`${preparedV3.sha}-`) && name.endsWith('.json'),
    );
    expect(attemptFilesV3.length).toBeGreaterThanOrEqual(2);
    const v3Attempts = await Promise.all(
      attemptFilesV3.map(async (name) =>
        ReleaseAttemptSchema.parse(
          JSON.parse(await readFile(path.join(attemptsDir, name), 'utf8')),
        ),
      ),
    );
    expect(
      v3Attempts.some(
        (attempt) =>
          attempt.sha === preparedV3.sha &&
          attempt.command === 'prewarm' &&
          attempt.status === 'rehearsed',
      ),
    ).toBe(true);
    expect(
      v3Attempts.some(
        (attempt) =>
          attempt.sha === preparedV3.sha &&
          attempt.command === 'auto' &&
          attempt.status === 'failed' &&
          attempt.stage === 'preflight' &&
          (attempt.failureDetail ?? '').includes('fixture-preflight-failed'),
      ),
    ).toBe(true);

    /* Fix 2: remove preflight failure marker WITHOUT editing CHANGELOG.md! */
    await rm(path.join(host.projectRoot, 'scripts/fail-preflight'));
    await git(host.projectRoot, 'add', '-A');
    await git(host.projectRoot, 'commit', '--quiet', '-m', 'fix: satisfy host preflight');
    await attestGate(host.projectRoot);

    /* Attempt 3 (--local via runReleaseProjectCommand): carries v3 -> v4, emits carriedNotesFrom, activates & verifies cleanly! */
    const invocation3 = '66666666-6666-4666-8666-666666666666';
    const attempt3 = await runCli('--local', '--json', '--invocation-id', invocation3);
    if (attempt3.exitCode !== 0) throw new Error(attempt3.stdout + attempt3.stderr);
    const v4 = JSON.parse(
      await readFile(path.join(host.projectRoot, 'package.json'), 'utf8'),
    ).version;
    const v4Sha = await git(host.projectRoot, 'rev-parse', 'HEAD');
    const changelogFinal = await readFile(
      path.join(host.projectRoot, 'CHANGELOG.md'),
      'utf8',
    );
    expect(changelogFinal).toContain(`## ${v4}`);
    expect(changelogFinal).toContain(featureNote);
    expect(changelogFinal).not.toContain(`## ${v2}`);
    expect(changelogFinal).not.toContain(`## ${v3}`);
    expect(changelogFinal).toContain('## 2026.09.24.1 — 2026-09-24');

    const progressFile = await defaultReleaseProgressFile(host.projectRoot, invocation3);
    const events = (await readFile(progressFile, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => ReleaseProgressEventSchema.parse(JSON.parse(line)));
    expect(events.find((event) => event.kind === 'release.named')).toMatchObject({
      kind: 'release.named',
      version: v4,
      naming: 'bumped',
      carriedNotesFrom: v3,
    });
    expect(
      await Bun.file(
        path.join(host.runtimeRoot, 'state', 'runtime', 'receipts', `${v4Sha}.json`),
      ).exists(),
    ).toBe(true);
    expect(v2Sha).not.toBe(v1Sha);

    /* Post-rollback negative control: roll back v4 -> v1, commit code change without Unreleased notes -> MUST REFUSE. */
    await rollbackProject(liveConfig(), v1Sha, host.executables);
    await writeFile(
      path.join(host.projectRoot, 'scripts/after-rollback.ts'),
      'export const afterRollback = true;\n',
    );
    await git(host.projectRoot, 'add', '.');
    await git(host.projectRoot, 'commit', '--quiet', '-m', 'fix: after rollback');
    await attestGate(host.projectRoot);
    const headBeforeRefusal = await git(host.projectRoot, 'rev-parse', 'HEAD');
    const postRollback = await runCli('--local', '--json');
    expect(postRollback.exitCode).not.toBe(0);
    expect(postRollback.stdout + postRollback.stderr).toContain(
      'product-notes-missing-or-ambiguous:',
    );
    expect(postRollback.stdout + postRollback.stderr).toContain(
      `${v4} was previously verified on this deployment`,
    );
    expect(await git(host.projectRoot, 'rev-parse', 'HEAD')).toBe(headBeforeRefusal);
    expect(await readFile(path.join(host.projectRoot, 'CHANGELOG.md'), 'utf8')).toContain(
      `## ${v4}`,
    );
  }, 300_000);
});
