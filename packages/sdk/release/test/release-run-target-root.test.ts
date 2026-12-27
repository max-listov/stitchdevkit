import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { createBunRuntimeAdapter } from '../src/adapters/bun-runtime.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import {
  nodePolicyDirectory,
  readThisNodeDeploymentFacts,
} from '../src/deployment/node-facts.ts';
import {
  hostAppsPlatformPaths,
  nodeObservationStateRootForContext,
} from '../src/host-apps/paths.ts';
import { projectLifecycleEventFromOperatorOutcome } from '../src/release/lifecycle-events.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';
import { refusedOperatorOutcome } from './fixtures/operator-outcome.ts';

const tempRoot = temporaryRoots();
const DEPLOYMENT: Pick<ReleaseObservationIdentity, 'deploymentId' | 'environment'> = {
  deploymentId: 'primary',
  environment: 'production',
};

async function createNodeRoot(): Promise<string> {
  const root = await realpath(await tempRoot('release-run-node-'));
  await mkdir(nodePolicyDirectory(root), { recursive: true });
  await writeNodeSettings(nodePolicyDirectory(root), {
    'apps-root': path.join(root, 'srv'),
    'env-root': path.join(root, 'etc'),
  });
  return root;
}

async function writeAppsProfile(
  root: string,
  nodeId: string,
  environment: 'production' | 'test',
): Promise<string> {
  const paths = hostAppsPlatformPaths({ targetRoot: root });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await writeFile(
    paths.profileFile,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId,
      environment,
      stateRoot: paths.stateRoot,
    })}\n`,
  );
  return paths.stateRoot;
}

function isolatedFixtureProject() {
  const noop = { executable: 'bun', args: ['-e', '0'] };
  return defineReleaseProject({
    id: 'isolated-fixture',
    branch: 'main',
    deployment: DEPLOYMENT,
    githubWorkflow: 'deploy.yml',
    environmentLink: '.env',
    verificationReportFile: 'runtime/last-release-verification.json',
    attemptReportFile: 'runtime/last-release-attempt.json',
    bootstrapSeedMarkerFile: 'runtime/bootstrap-seed.json',
    stateDirectories: ['runtime', 'logs'],
    retainedReleases: 2,
    lockWaitSeconds: 60,
    runtime: createBunRuntimeAdapter({
      packageFile: 'package.json',
      lockfile: 'bun.lock',
    }),
    processSupervisor: createSystemdSupervisor({
      processes: { 'isolated-worker': { unit: 'isolated-worker.service' } },
    }),
    commands: { gates: noop, install: noop, build: noop, preflight: noop },
    candidate: { ttlSeconds: 3600, identityFiles: ['package.json', 'bun.lock'] },
    impact: { ignoredPaths: ['README.md'] },
    runtimeErrorSignals: { errorLog: ['\\bReferenceError\\b'], combinedLog: [] },
    processes: [
      {
        name: 'isolated-worker',
        cwd: '.',
        executable: 'src/index.ts',
        outputs: ['src'],
        stateRootEnv: [],
        logs: {
          out: 'logs/out.log',
          error: 'logs/error.log',
          combined: 'logs/combined.log',
        },
      },
    ],
    probes: [],
    recovery: {
      verificationFailure: {
        withoutDatabaseChanges: 'rollback',
        withDatabaseChanges: 'manual',
      },
    },
  });
}

async function prepareIsolatedReleaseRun(options: { withAppsProfile?: boolean } = {}) {
  const ambientRoot = await createNodeRoot();
  const ambientStateRoot = await writeAppsProfile(
    ambientRoot,
    'ambient-node',
    'production',
  );
  const isolatedRoot = await createNodeRoot();
  const isolatedStateRoot = options.withAppsProfile
    ? await writeAppsProfile(isolatedRoot, 'isolated-node', 'test')
    : null;

  const projectRoot = await realpath(await tempRoot('release-run-project-'));
  await mkdir(path.join(projectRoot, 'src'), { recursive: true });
  await mkdir(path.join(projectRoot, 'scripts/release'), { recursive: true });
  await writeFile(
    path.join(projectRoot, 'package.json'),
    `${JSON.stringify({
      name: 'isolated-fixture',
      version: '1.0.0',
      private: true,
      packageManager: `bun@${Bun.version}`,
    })}\n`,
  );
  await writeFile(path.join(projectRoot, 'bun.lock'), '{ "lockfileVersion": 1 }\n');
  await writeFile(
    path.join(projectRoot, '.passport.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      identity: {
        project: 'isolated-fixture',
        repositoryId: 'owner/isolated-fixture',
      },
      domain: { sites: [] },
    })}\n`,
  );
  await writeFile(path.join(projectRoot, 'src/index.ts'), 'export const ready = true;\n');
  const runnerEntrypoint = path.join(projectRoot, 'scripts/release/runner.ts');
  await writeFile(runnerEntrypoint, 'export {};\n');

  const deploymentRoot = path.join(
    isolatedRoot,
    'srv',
    'isolated-fixture-primary-production',
  );
  const bareRepo = path.join(deploymentRoot, 'repo.git');
  await mkdir(path.dirname(bareRepo), { recursive: true });

  const envFile = path.join(isolatedRoot, 'etc', 'isolated-fixture', 'production.env');
  await mkdir(path.dirname(envFile), { recursive: true });
  await writeFileExactMode(envFile, 'PORT=3000\n', { mode: 0o600 });

  await git(projectRoot, 'init', '-b', 'main');
  await git(projectRoot, 'add', '-A');
  await commit(projectRoot, 'init');
  await git(path.dirname(bareRepo), 'clone', '--bare', projectRoot, bareRepo);
  const sha = (await git(projectRoot, 'rev-parse', 'HEAD')).trim();

  const config = defineReleaseDeployConfig({
    project: isolatedFixtureProject(),
    projectRoot,
    artifactRoot: path.join(projectRoot, '.release-artifacts'),
    runnerEntrypoint,
  });

  return {
    ambientRoot,
    ambientStateRoot,
    isolatedRoot,
    isolatedStateRoot,
    deploymentRoot,
    projectRoot,
    runnerEntrypoint,
    sha,
    config,
  };
}

function fixtureProjectSource(): string {
  const releaseIndex = path.resolve(import.meta.dir, '../src/index.ts');
  const adaptersIndex = path.resolve(import.meta.dir, '../src/adapters/index.ts');
  const { runtime: _r, processSupervisor: _s, ...plain } = isolatedFixtureProject();
  return [
    `import { createBunRuntimeAdapter, createSystemdSupervisor } from ${JSON.stringify(adaptersIndex)};`,
    `import { defineReleaseDeployConfig, defineReleaseProject } from ${JSON.stringify(releaseIndex)};`,
    `const project = defineReleaseProject({ ...${JSON.stringify(plain)},`,
    "  runtime: createBunRuntimeAdapter({ packageFile: 'package.json', lockfile: 'bun.lock' }),",
    "  processSupervisor: createSystemdSupervisor({ processes: { 'isolated-worker': { unit: 'isolated-worker.service' } } }),",
    '});',
  ].join('\n');
}

test('runReleaseProjectCommand release-run binds and checks node facts under node.targetRoot instead of the ambient host, and refuses foreign roots', async () => {
  const fixture = await prepareIsolatedReleaseRun();
  const driver = path.join(fixture.projectRoot, 'scripts/release/driver.ts');
  const projectCommand = path.resolve(
    import.meta.dir,
    '../src/release/project-command.ts',
  );
  await writeFile(
    driver,
    [
      fixtureProjectSource(),
      `import { runReleaseProjectCommand } from ${JSON.stringify(projectCommand)};`,
      'const [mode, ...args] = Bun.argv.slice(2);',
      `const projectRoot = ${JSON.stringify(fixture.projectRoot)};`,
      `const runnerEntrypoint = ${JSON.stringify(fixture.runnerEntrypoint)};`,
      `const isolatedRoot = ${JSON.stringify(fixture.isolatedRoot)};`,
      'const releaseDeployConfig = defineReleaseDeployConfig({',
      '  project,',
      '  projectRoot,',
      `  artifactRoot: ${JSON.stringify(path.join(fixture.projectRoot, '.release-artifacts'))},`,
      '  runnerEntrypoint,',
      '});',
      'await runReleaseProjectCommand({',
      '  declaration: { releaseDeployConfig },',
      '  projectRoot,',
      '  args,',
      "  ...(mode === 'isolated' ? { node: { targetRoot: isolatedRoot } } : {}),",
      '});',
    ].join('\n'),
  );

  const run = (mode: 'isolated' | 'ambient', args: string[]) =>
    runProcess([process.execPath, driver, mode, ...args], fixture.projectRoot, {
      timeoutMs: 120_000,
      environmentWith: { DEVKIT_NODE_ROOT: fixture.ambientRoot },
    });

  /* Positive control: isolated node.targetRoot succeeds even while ambient DEVKIT_NODE_ROOT names a different host profile. */
  const ok = await run('isolated', ['release-run', 'prewarm', '--sha', fixture.sha]);
  expect(ok.exitCode).toBe(0);
  expect(ok.stderr).not.toContain('node-facts-foreign');
  expect(ok.stderr).not.toContain('error:');
  const attempt = JSON.parse(
    await readFile(
      path.join(fixture.deploymentRoot, 'state/runtime/last-release-attempt.json'),
      'utf8',
    ),
  );
  expect(attempt).toMatchObject({ sha: fixture.sha, status: 'rehearsed' });
  expect(existsSync(path.join(fixture.ambientRoot, 'srv'))).toBe(false);
  expect(existsSync(fixture.ambientStateRoot)).toBe(false);

  /* Negative control 1: mismatched --node-runtime-base under node.targetRoot still fails closed with node-facts-foreign. */
  const foreignUnderIsolated = await run('isolated', [
    'release-run',
    'prewarm',
    '--sha',
    fixture.sha,
    '--node-runtime-base',
    path.join(fixture.ambientRoot, 'srv'),
  ]);
  expect(foreignUnderIsolated.exitCode).toBe(1);
  expect(foreignUnderIsolated.stderr).toContain(
    `node-facts-foreign: this release was bound to facts this node does not answer (the apps root ${path.join(fixture.ambientRoot, 'srv')}, this node: ${path.join(fixture.isolatedRoot, 'srv')})`,
  );
  expect(foreignUnderIsolated.stderr).toContain(
    nodePolicyDirectory(fixture.isolatedRoot),
  );

  /* Negative control 2: omitting node.targetRoot still enforces binding against the ambient node profile. */
  const foreignUnderAmbient = await run('ambient', [
    'release-run',
    'prewarm',
    '--sha',
    fixture.sha,
    '--node-runtime-base',
    path.join(fixture.isolatedRoot, 'srv'),
  ]);
  expect(foreignUnderAmbient.exitCode).toBe(1);
  expect(foreignUnderAmbient.stderr).toContain(
    `node-facts-foreign: this release was bound to facts this node does not answer (the apps root ${path.join(fixture.isolatedRoot, 'srv')}, this node: ${path.join(fixture.ambientRoot, 'srv')})`,
  );
  expect(foreignUnderAmbient.stderr).toContain(nodePolicyDirectory(fixture.ambientRoot));
}, 120_000);

test('in-process runReleaseProjectCommand release-run with node.targetRoot uses targetRoot apps-profile and refuses mismatched appsRoot', async () => {
  const fixture = await prepareIsolatedReleaseRun({ withAppsProfile: true });
  const errors: string[] = [];
  const previousExit = process.exitCode;
  process.exitCode = 0;
  try {
    await runReleaseProjectCommand({
      declaration: { releaseDeployConfig: fixture.config },
      projectRoot: fixture.projectRoot,
      args: ['release-run', 'prewarm', '--sha', fixture.sha],
      node: {
        targetRoot: fixture.isolatedRoot,
        askNode: async (request) =>
          readThisNodeDeploymentFacts({
            identity: request.identity,
            environmentLink: request.environmentLink,
            targetRoot: fixture.isolatedRoot,
          }),
      },
      writeError: (line) => errors.push(line),
    });
    expect(errors).toEqual([]);
    expect(process.exitCode).toBe(0);
    if (fixture.isolatedStateRoot === null)
      throw new Error('expected isolated stateRoot');
    const registry = JSON.parse(
      await readFile(
        path.join(fixture.isolatedStateRoot, 'deployment-roots.json'),
        'utf8',
      ),
    );
    expect(registry.deployments).toEqual([
      expect.objectContaining({
        identity: {
          schemaVersion: 1,
          projectId: 'isolated-fixture',
          deploymentId: 'primary',
          environment: 'production',
        },
        runtimeRoot: fixture.deploymentRoot,
      }),
    ]);

    /* Direct engine command (without `release-run`) also binds and checks against node.targetRoot. */
    await runReleaseProjectCommand({
      declaration: { releaseDeployConfig: fixture.config },
      projectRoot: fixture.projectRoot,
      args: ['prewarm', '--sha', fixture.sha],
      node: { targetRoot: fixture.isolatedRoot },
      writeError: (line) => errors.push(line),
    });
    expect(errors).toEqual([]);
    expect(process.exitCode).toBe(0);

    const isolatedPaths = hostAppsPlatformPaths({ targetRoot: fixture.isolatedRoot });
    expect(
      nodeObservationStateRootForContext({
        stateRoot: isolatedPaths.stateRoot,
        profileFile: isolatedPaths.profileFile,
        targetRoot: fixture.isolatedRoot,
      }),
    ).toBe(isolatedPaths.observationStateRoot);
    const customStateRoot = path.join(fixture.isolatedRoot, 'custom-state');
    expect(
      nodeObservationStateRootForContext({
        stateRoot: customStateRoot,
        profileFile: isolatedPaths.profileFile,
        targetRoot: fixture.isolatedRoot,
      }),
    ).toBe(path.join(customStateRoot, 'node-release-observation'));

    /* Negative control: explicit foreign --node-runtime-base is still refused against isolated targetRoot. */
    const wrongAppsRoot = path.join(fixture.ambientRoot, 'srv');
    await runReleaseProjectCommand({
      declaration: { releaseDeployConfig: fixture.config },
      projectRoot: fixture.projectRoot,
      args: [
        'release-run',
        'prewarm',
        '--sha',
        fixture.sha,
        '--node-runtime-base',
        wrongAppsRoot,
      ],
      node: { targetRoot: fixture.isolatedRoot },
      writeError: (line) => errors.push(line),
    });
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain(
      `node-facts-foreign: this release was bound to facts this node does not answer (the apps root ${wrongAppsRoot}, this node: ${path.join(fixture.isolatedRoot, 'srv')})`,
    );
  } finally {
    process.exitCode = previousExit ?? 0;
  }
}, 120_000);

test('sibling runner commands (gc and observation-operator-record) honor capabilities.targetRoot over conflicting ambient DEVKIT_NODE_ROOT', async () => {
  const fixture = await prepareIsolatedReleaseRun({ withAppsProfile: true });
  const isolatedPaths = hostAppsPlatformPaths({ targetRoot: fixture.isolatedRoot });
  const ambientPaths = hostAppsPlatformPaths({ targetRoot: fixture.ambientRoot });
  const previousExit = process.exitCode;
  process.exitCode = 0;
  try {
    await runReleaseProjectCommand({
      declaration: { releaseDeployConfig: fixture.config },
      projectRoot: fixture.projectRoot,
      args: ['release-run', 'prewarm', '--sha', fixture.sha],
      node: { targetRoot: fixture.isolatedRoot },
    });
    expect(process.exitCode).toBe(0);
  } finally {
    process.exitCode = previousExit ?? 0;
  }

  /* Corrupt ambient profile.json so any command reading DEVKIT_NODE_ROOT fails immediately. */
  await writeFile(ambientPaths.profileFile, '{broken-ambient-profile\n');

  const identity: ReleaseObservationIdentity = {
    schemaVersion: 1,
    projectId: 'isolated-fixture',
    ...DEPLOYMENT,
  };
  const { result, finished } = await refusedOperatorOutcome({
    root: await tempRoot('operator-outcome-target-root-'),
    observation: identity,
  });
  const event = projectLifecycleEventFromOperatorOutcome({ result, finished });
  if (!event) throw new Error('expected operator outcome lifecycle event');
  const eventsFile = path.join(fixture.isolatedRoot, 'operator-events.json');
  await writeFile(
    eventsFile,
    `${JSON.stringify({ schema: 'release-operator-outcomes/v1', events: [event] })}\n`,
  );

  const runnerModule = path.resolve(import.meta.dir, '../src/runner/runner.ts');
  const projectModule = path.resolve(import.meta.dir, '../src/contract/project.ts');
  const nodeFactsModule = path.resolve(
    import.meta.dir,
    '../src/deployment/node-facts.ts',
  );
  const driver = path.join(fixture.isolatedRoot, 'run-sibling-commands.ts');
  await writeFile(
    driver,
    [
      fixtureProjectSource(),
      `import { bindReleaseProject } from ${JSON.stringify(projectModule)};`,
      `import { readThisNodeDeploymentFacts } from ${JSON.stringify(nodeFactsModule)};`,
      `import { runReleaseEngineCli } from ${JSON.stringify(runnerModule)};`,
      `const isolatedRoot = ${JSON.stringify(fixture.isolatedRoot)};`,
      `const projectRoot = ${JSON.stringify(fixture.projectRoot)};`,
      'const [cmd = "", ...rest] = Bun.argv.slice(2);',
      `const facts = await readThisNodeDeploymentFacts({ identity: ${JSON.stringify(identity)}, environmentLink: '.env', targetRoot: isolatedRoot });`,
      'const bound = bindReleaseProject(project, facts.facts);',
      'await runReleaseEngineCli(bound, projectRoot, [cmd, ...rest], { targetRoot: isolatedRoot });',
    ].join('\n'),
  );

  const gcRun = await runProcess(
    [process.execPath, driver, 'gc', '--sha', fixture.sha],
    fixture.projectRoot,
    {
      timeoutMs: 60_000,
      environmentWith: { DEVKIT_NODE_ROOT: fixture.ambientRoot },
    },
  );
  expect({ exitCode: gcRun.exitCode, stderr: gcRun.stderr }).toEqual({
    exitCode: 0,
    stderr: '',
  });

  const obsRun = await runProcess(
    [
      process.execPath,
      driver,
      'observation-operator-record',
      '--events-file',
      eventsFile,
    ],
    fixture.projectRoot,
    {
      timeoutMs: 60_000,
      environmentWith: { DEVKIT_NODE_ROOT: fixture.ambientRoot },
    },
  );
  expect({ exitCode: obsRun.exitCode, stderr: obsRun.stderr }).toEqual({
    exitCode: 0,
    stderr: '',
  });
  expect(JSON.parse(obsRun.stdout)).toMatchObject({
    schema: 'release-operator-outcome-record/v1',
    outcomes: [{ status: 'appended' }],
  });
  expect(existsSync(isolatedPaths.observationStateRoot)).toBe(true);
  expect(existsSync(ambientPaths.observationStateRoot)).toBe(false);
}, 120_000);
