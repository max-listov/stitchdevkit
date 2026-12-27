import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitVersion } from '../../src/devkit-version.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { releaseDeclarationOf } from '../src/app/app-module.ts';
import { bunApi, defineApp } from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { resolveReleaseNodeFacts } from '../src/deployment/node-facts.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import { releaseDeployConfigOf } from '../src/release/project-declaration.ts';
import {
  type ReleaseCommandResult,
  ReleaseCommandResultSchema,
} from '../src/release/result-schema.ts';
import { runDeployCli } from '../src/runner/deploy.ts';
import { runDevkitRelease } from '../src/runner/release-runner-bin.ts';
import {
  generatedRunnerSource,
  releaseRunnerProgram,
} from '../src/runner/release-runner-program.ts';
import { bundleRuntimeProgram } from '../src/runtime/artifact.ts';
import { concludeReleaseTransition } from '../src/transports/release-transition-conclude.ts';
import {
  boundDeployConfig,
  boundManagedApplicationRelease,
} from './fixtures/bound-release-project.ts';
import { releaseNodeContext } from './fixtures/release-node-context.ts';

const tempRoot = temporaryRoots();
const CLI = path.resolve(import.meta.dir, '../src/runner/release-runner-cli.ts');

async function createMultiEnvProject(root: string): Promise<string> {
  await mkdir(path.join(root, 'packages/api'), { recursive: true });
  await mkdir(path.join(root, 'node_modules'), { recursive: true });
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'multi-env-demo',
      release: { kind: 'patch', audience: [], migration: '' },
      private: true,
      workspaces: ['packages/*'],
      scripts: { check: 'true', test: 'true', build: 'true' },
    }),
  );
  await writeFile(
    path.join(root, 'packages/api/package.json'),
    JSON.stringify({
      name: '@demo/api',
      scripts: { check: 'true', test: 'true', build: 'true' },
    }),
  );
  await writeFile(path.join(root, 'bun.lock'), 'lock\n');
  const declaration = path.join(root, 'devkit.config.ts');
  await writeFile(
    declaration,
    [
      "import { bunApi, defineApp } from 'stitchdevkit/app';",
      'export default defineApp({',
      "  id: 'demo',",
      "  roles: { api: bunApi({ dir: 'packages/api' }) },",
      '  environments: {',
      "    production: { env: { plain: { APP_ENV: 'prod' } } },",
      "    stage: { env: { plain: { APP_ENV: 'stage' } } },",
      '  },',
      '});',
      '',
    ].join('\n'),
  );
  return declaration;
}

describe('generated runner pins target environment and isolates artifact roots', () => {
  test('stage and production produce distinct generatedRunnerSource bytes and isolated artifactRoot', async () => {
    const root = await tempRoot('gen-runner-env-split-');
    const declaration = await createMultiEnvProject(root);
    const app = defineApp({
      id: 'demo',
      roles: { api: bunApi({ dir: 'packages/api' }) },
      environments: { production: {}, stage: {} },
    });
    const prodRelease = await expandApp(app, root, { environment: 'production' });
    const stageRelease = await expandApp(app, root, { environment: 'stage' });

    const prodConfig = releaseDeployConfigOf(
      { managedApplicationRelease: prodRelease },
      root,
      { generatedRunner: { declaration, program: CLI } },
    );
    const stageConfig = releaseDeployConfigOf(
      { managedApplicationRelease: stageRelease },
      root,
      { generatedRunner: { declaration, program: CLI } },
    );

    expect(prodConfig.generatedRunner?.environment).toBe('production');
    expect(stageConfig.generatedRunner?.environment).toBe('stage');
    expect(prodConfig.artifactRoot).toBe(path.join(root, '.release-artifacts'));
    expect(stageConfig.artifactRoot).toBe(
      path.join(root, '.release-artifacts', 'deployments', 'stage'),
    );

    const prodProgram = releaseRunnerProgram(prodConfig);
    const stageProgram = releaseRunnerProgram(stageConfig);
    const prodSource = prodProgram.files?.[prodProgram.entrypoint] ?? '';
    const stageSource = stageProgram.files?.[stageProgram.entrypoint] ?? '';
    expect(prodSource).toContain('environment: "production"');
    expect(stageSource).toContain('environment: "stage"');
    expect(prodSource).not.toBe(stageSource);

    /* Without environment, generatedRunnerSource omits the line (backward compatibility). */
    const unpinned = generatedRunnerSource({
      entrypoint: path.join(root, 'runner.ts'),
      declaration,
      projectRoot: root,
    });
    expect(unpinned).not.toContain('environment:');

    /* Negative control: disagreeing generatedRunner.environment and project environment fail closed. */
    expect(() =>
      defineReleaseDeployConfig({
        ...prodConfig,
        generatedRunner: { declaration, program: CLI, environment: 'stage' },
      }),
    ).toThrow('disagrees with project environment');
    expect(() =>
      defineReleaseDeployConfig({
        ...prodConfig,
        generatedRunner: { declaration, program: CLI, environment: 'BAD_ENV' },
      }),
    ).toThrow('Invalid generatedRunner.environment');
  });

  test('executing bundled stage generatedRunner without -e expands stage and refuses mismatched -e or bind', async () => {
    const root = await tempRoot('gen-runner-exec-stage-');
    const declaration = await createMultiEnvProject(root);
    await symlink(devkitPackageRoot, path.join(root, 'node_modules/stitchdevkit'), 'dir');

    const loaded = await loadOnDemand(() => import(declaration));
    const expandedStage = await releaseDeclarationOf(loaded, root, {
      environment: 'stage',
    });
    const stageConfig = releaseDeployConfigOf(expandedStage, root, {
      generatedRunner: { declaration, program: CLI, environment: 'stage' },
    });
    const program = releaseRunnerProgram(stageConfig);
    const bundled = await bundleRuntimeProgram({
      entrypoint: program.entrypoint,
      ...(program.files ? { files: program.files, graphEntry: program.graphRoot } : {}),
      entry: 'release-runner.js',
    });
    const outDir = await tempRoot('gen-runner-node-dir-');
    const runnerFile = path.join(outDir, 'release-runner.js');
    await writeFile(runnerFile, new Uint8Array(await bundled.executable.arrayBuffer()));

    /* Invoked on a node WITHOUT -e and OUTSIDE the repository: must resolve stage via pinned env + appTree. */
    const explainRun = await runProcess(
      [process.execPath, runnerFile, 'explain', '--json'],
      outDir,
    );
    expect(explainRun.exitCode).toBe(0);
    const explained = JSON.parse(explainRun.stdout);
    expect(explained.observation.environment).toBe('stage');
    expect(explained.productRelease.target).toBe('stage');
    expect(explained.productRelease.unit.targets).toEqual(['production', 'stage']);

    /* Matching -e stage succeeds. */
    const matchingRun = await runProcess(
      [process.execPath, runnerFile, '-e', 'stage', 'explain', '--json'],
      outDir,
    );
    expect(matchingRun.exitCode).toBe(0);
    expect(JSON.parse(matchingRun.stdout).observation.environment).toBe('stage');

    /* Mismatched -e production fails closed with runner-environment-mismatch. */
    const mismatchFlag = await runProcess(
      [process.execPath, runnerFile, '-e', 'production', 'explain'],
      outDir,
    );
    expect(mismatchFlag.exitCode).toBe(1);
    expect(mismatchFlag.stderr).toContain('runner-environment-mismatch');
    expect(mismatchFlag.stderr).toContain('Next: devkit explain');

    /* Mismatched `bind production` and `bind --json production` and `-e stage bind production` all fail closed. */
    const mismatchBind = await runProcess(
      [process.execPath, runnerFile, 'bind', 'production', '--node', 'box'],
      outDir,
    );
    expect(mismatchBind.exitCode).toBe(1);
    expect(mismatchBind.stderr).toContain('runner-environment-mismatch');

    const mismatchBindJson = await runProcess(
      [process.execPath, runnerFile, 'bind', '--json', 'production', '--node', 'box'],
      outDir,
    );
    expect(mismatchBindJson.exitCode).toBe(1);
    expect(mismatchBindJson.stderr).toContain('runner-environment-mismatch');

    const mismatchFlagAndBind = await runProcess(
      [
        process.execPath,
        runnerFile,
        '-e',
        'stage',
        'bind',
        'production',
        '--node',
        'box',
      ],
      outDir,
    );
    expect(mismatchFlagAndBind.exitCode).toBe(1);
    expect(mismatchFlagAndBind.stderr).toContain('runner-environment-mismatch');
  }, 120_000);

  test('runDevkitRelease preserves -e validation for non-defineApp declarations and usage errors', async () => {
    const root = await tempRoot('devkit-release-env-guard-');
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await mkdir(path.join(root, 'node_modules'), { recursive: true });
    await symlink(devkitPackageRoot, path.join(root, 'node_modules/stitchdevkit'), 'dir');
    await writeFile(
      path.join(root, 'scripts/release/declaration.ts'),
      [
        "import { defineManagedApplicationRelease } from 'stitchdevkit/release';",
        'export const managedApplicationRelease = defineManagedApplicationRelease({',
        '  application: {',
        "    id: 'legacy-app',",
        "    entrypoint: 'dist/index.js',",
        "    inputs: ['src/**'],",
        "    outputs: ['dist'],",
        "    scripts: { check: 'check', test: 'test', build: 'build' },",
        "    runtime: { user: 'app' },",
        '    resourceBudget: { memoryMb: 256, cpuPercent: 100 },',
        '  },',
        '  project: {',
        "    branch: 'main',",
        "    stateDirectories: ['logs', 'runtime'],",
        "    runtimeErrorSignals: { errorLog: [], combinedLog: ['ERROR'] },",
        '  },',
        '  readiness: { async verify() {} },',
        '});',
        '',
      ].join('\n'),
    );

    const prevExit = process.exitCode;
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
    try {
      process.exitCode = 0;
      await runDevkitRelease({
        cwd: root,
        args: ['-e', 'stage', 'explain'],
        program: CLI,
        devkit: {
          verify: async () => ({
            version: devkitVersion(),
          }),
        },
      });
      expect(process.exitCode).toBe(1);
      expect(errors.join('\n')).toContain('deployment-binding-environment-undeclared');

      errors.length = 0;
      process.exitCode = 0;
      await runDevkitRelease({
        cwd: root,
        args: ['-e', 'BAD_ENV', 'explain'],
        program: CLI,
        devkit: {
          verify: async () => ({
            version: devkitVersion(),
          }),
        },
      });
      expect(process.exitCode).toBe(2);
      expect(errors.join('\n')).toContain('invalid environment name for -e');
    } finally {
      console.error = origError;
      process.exitCode = prevExit ?? 0;
    }

    /* Direct runDevkitRelease on multi-env defineApp with -e stage and --help on non-prod multi-env. */
    const multiEnvRoot = await tempRoot('devkit-release-multi-env-');
    const multiDecl = await createMultiEnvProject(multiEnvRoot);
    await symlink(
      devkitPackageRoot,
      path.join(multiEnvRoot, 'node_modules/stitchdevkit'),
      'dir',
    );
    const out: string[] = [];
    const prev = process.exitCode;
    try {
      process.exitCode = 0;
      await runDevkitRelease({
        cwd: multiEnvRoot,
        args: ['-e', 'stage', 'explain', '--json'],
        program: CLI,
        write: (line) => out.push(line),
        devkit: { verify: async () => ({ version: devkitVersion() }) },
      });
      expect(process.exitCode).toBe(0);
      expect(JSON.parse(out.join('\n')).observation.environment).toBe('stage');

      /* Non-production multi-env declaration still prints --help instead of failing app-environment-required. */
      await writeFile(
        multiDecl,
        [
          "import { bunApi, defineApp } from 'stitchdevkit/app';",
          'export default defineApp({',
          "  id: 'demo',",
          "  roles: { api: bunApi({ dir: 'packages/api' }) },",
          '  environments: { stage: {}, canary: {} },',
          '});',
          '',
        ].join('\n'),
      );
      out.length = 0;
      process.exitCode = 0;
      await runDevkitRelease({
        cwd: multiEnvRoot,
        args: ['--help'],
        program: CLI,
        write: (line) => out.push(line),
        devkit: { verify: async () => ({ version: devkitVersion() }) },
      });
      expect(process.exitCode).toBe(0);
      expect(out.join('\n')).toContain('Usage: devkit release');
    } finally {
      process.exitCode = prev ?? 0;
    }

    /* Fail-closed pinned environment checks in project-command & canonical releaseDeployConfig. */
    const directProd = boundManagedApplicationRelease({
      application: {
        id: 'direct-app',
        entrypoint: 'dist/index.js',
        inputs: ['src/**'],
        outputs: ['dist'],
        scripts: { check: 'check', test: 'test', build: 'build' },
        runtime: { user: 'app' },
        resourceBudget: { memoryMb: 256, cpuPercent: 100 },
      },
      project: {
        branch: 'main',
        stateDirectories: ['logs', 'runtime'],
        runtimeErrorSignals: { errorLog: [], combinedLog: ['ERROR'] },
      },
      observation: { deploymentId: 'primary', environment: 'production' },
      readiness: { async verify() {} },
    });
    const pinnedErrors: string[] = [];
    const prev2 = process.exitCode;
    try {
      process.exitCode = 0;
      await runReleaseProjectCommand({
        declaration: { managedApplicationRelease: directProd },
        projectRoot: root,
        args: ['explain'],
        environment: 'BAD_PIN',
        writeError: (text) => pinnedErrors.push(text),
      });
      expect(process.exitCode).toBe(1);
      expect(pinnedErrors.join('\n')).toContain('invalid pinned runner environment');

      pinnedErrors.length = 0;
      process.exitCode = 0;
      await runReleaseProjectCommand({
        declaration: { managedApplicationRelease: directProd },
        projectRoot: root,
        args: ['explain'],
        environment: 'stage',
        writeError: (text) => pinnedErrors.push(text),
      });
      expect(process.exitCode).toBe(1);
      expect(pinnedErrors.join('\n')).toContain(
        'declares environment production, not pinned runner environment stage',
      );
    } finally {
      process.exitCode = prev2 ?? 0;
    }

    const canonicalConfig = releaseDeployConfigOf(
      { managedApplicationRelease: directProd },
      root,
    );
    const wrappedCanonical = releaseDeployConfigOf(
      { releaseDeployConfig: canonicalConfig },
      root,
      {
        generatedRunner: {
          declaration: path.join(root, 'scripts/release/declaration.ts'),
          program: CLI,
        },
      },
    );
    expect(wrappedCanonical.generatedRunner?.environment).toBe('production');
  });

  test('resolveReleaseNodeFacts adopts unregistered conventional /srv/<id> only for primary/production, never stage', async () => {
    const root = await tempRoot('node-facts-stage-isolation-');
    const appsRoot = path.join(root, 'srv');
    const stateRoot = path.join(root, 'state');
    const conventional = path.join(appsRoot, 'shop');
    await mkdir(conventional, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    const nodeProfile: Parameters<typeof resolveReleaseNodeFacts>[0]['nodeProfile'] = {
      appsRoot,
      envRoot: path.join(root, 'etc'),
    };

    const prod = await resolveReleaseNodeFacts({
      identity: {
        schemaVersion: 1,
        projectId: 'shop',
        deploymentId: 'primary',
        environment: 'production',
      },
      environmentLink: '.env',
      nodeProfile,
      stateRoot,
    });
    expect(prod.deploymentRoot).toBe(conventional);
    expect(prod.facts.runtimeRoot).toBe(conventional);

    const stage = await resolveReleaseNodeFacts({
      identity: {
        schemaVersion: 1,
        projectId: 'shop',
        deploymentId: 'primary',
        environment: 'stage',
      },
      environmentLink: '.env',
      nodeProfile,
      stateRoot,
    });
    expect(stage.deploymentRoot).toBe(path.join(appsRoot, 'shop-primary-stage'));
    expect(stage.facts.runtimeRoot).toBeUndefined();

    const canaryProd = await resolveReleaseNodeFacts({
      identity: {
        schemaVersion: 1,
        projectId: 'shop',
        deploymentId: 'canary',
        environment: 'production',
      },
      environmentLink: '.env',
      nodeProfile,
      stateRoot,
    });
    expect(canaryProd.deploymentRoot).toBe(path.join(appsRoot, 'shop-canary-production'));
    expect(canaryProd.facts.runtimeRoot).toBeUndefined();
  });

  test('beforeDeploy, afterVerifiedDeploy, and deployObserver.terminal receive target environment context', async () => {
    const root = await tempRoot('hooks-env-context-');
    await createMultiEnvProject(root);
    const app = defineApp({
      id: 'demo',
      roles: { api: bunApi({ dir: 'packages/api' }) },
      environments: { production: {}, stage: {} },
    });
    const stageNode = await releaseNodeContext({
      projectId: 'demo',
      deploymentId: 'primary',
      environment: 'stage',
    });
    const seen: { before?: string; after?: string } = {};
    const sampleResult = (status: 'succeeded' | 'failed'): ReleaseCommandResult =>
      ReleaseCommandResultSchema.parse({
        schemaVersion: 4,
        command: 'deploy',
        transport: 'direct',
        status,
        sha: '1111111111111111111111111111111111111111',
        runId: null,
        startedAt: '2026-12-16T00:00:00.000Z',
        finishedAt: '2026-12-16T00:00:01.000Z',
        durationMs: 1000,
        orchestration: [],
        unattributedOrchestration: [],
        stages: [],
        cleanup: null,
        freshVerification: null,
        verificationOperations: [],
        activationOperations: [],
        plan: null,
        candidate: null,
        processActions: {},
        processDecisions: {},
        serviceAvailability: {
          targetBindingStrategy: 'disruptive',
          status: 'not-measured',
          interruptionMs: null,
        },
        publication: null,
        probes: {},
        reportPaths: [],
        failure:
          status === 'failed'
            ? {
                stage: 'preflight',
                kind: 'stage-failed',
                detail: 'failed',
                recovery: 'not-needed',
              }
            : null,
        slo: { budget: 'full', limitMs: 1, durationMs: 0, breached: false },
      });
    await runReleaseProjectCommand({
      declaration: {
        default: app,
        beforeDeploy: ({ environment }) => {
          seen.before = environment;
        },
        afterVerifiedDeploy: async ({ environment }) => {
          seen.after = environment;
        },
      },
      projectRoot: root,
      node: stageNode,
      args: ['-e', 'stage', 'deploy', '--direct'],
      deps: {
        deploy: async () => sampleResult('succeeded'),
      },
    });
    expect(seen).toEqual({ before: 'stage', after: 'stage' });

    const stageRelease = boundManagedApplicationRelease({
      application: {
        id: 'demo',
        entrypoint: 'dist/index.js',
        inputs: ['src/**'],
        outputs: ['dist'],
        scripts: { check: 'check', test: 'test', build: 'build' },
        runtime: { user: 'demo' },
        resourceBudget: { memoryMb: 256, cpuPercent: 100 },
      },
      project: {
        branch: 'main',
        stateDirectories: ['logs', 'runtime'],
        runtimeErrorSignals: { errorLog: [], combinedLog: ['ERROR'] },
      },
      observation: { deploymentId: 'primary', environment: 'stage' },
      readiness: { async verify() {} },
    });
    const stageDeployConfig = boundDeployConfig(
      releaseDeployConfigOf({ managedApplicationRelease: stageRelease }, root),
      { runtimeRoot: '/srv/demo-primary-stage' },
    );
    let observerContext: { environment: string; deploymentId: string } | undefined;
    await concludeReleaseTransition({
      config: stageDeployConfig,
      result: sampleResult('failed'),
      servingBefore: null,
      terminal: (_result, _transition, context) => {
        observerContext = context;
      },
    });
    expect(observerContext).toEqual({
      environment: 'stage',
      deploymentId: 'primary',
    });

    /* Real runDeployCli early-fail path delivers stage context to deployObserver.terminal (falsifies deploy-release.ts). */
    const gitInit = await runProcess(['git', 'init', '-b', 'main'], root);
    expect(gitInit.exitCode).toBe(0);
    const gitCommit = await runProcess(
      [
        'git',
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'init',
      ],
      root,
    );
    expect(gitCommit.exitCode).toBe(0);
    const earlyFailStageConfig = {
      ...stageDeployConfig,
      componentGraph: undefined,
    };
    let earlyFailContext: { environment: string; deploymentId: string } | undefined;
    const prevExit = process.exitCode;
    try {
      process.exitCode = 0;
      await runDeployCli(
        earlyFailStageConfig,
        ['--direct', '--progress-file', path.join(root, 'progress.ndjson')],
        {
          terminal: (_result, _transition, context) => {
            earlyFailContext = context;
          },
        },
        { suppressOutput: true },
      );
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = prevExit ?? 0;
    }
    expect(earlyFailContext).toEqual({
      environment: 'stage',
      deploymentId: 'primary',
    });
  });
});
