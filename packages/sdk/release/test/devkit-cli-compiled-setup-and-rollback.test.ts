import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import {
  type PackageRegistry,
  startPackageRegistry,
} from '../../../../test/fixtures/package-registry.ts';
import {
  installConsumer,
  packedDevkit,
} from '../../../../test/fixtures/packed-consumer.ts';
import { preparedTreeDigest } from '../../../../test/fixtures/prepared-sdk.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import {
  DevkitEnvOutputSchema,
  DevkitReleasesOutputSchema,
  DevkitRollbackOutputSchema,
  DevkitSetupOutputSchema,
} from '../src/cli/index.ts';
import { nodePolicyDirectory } from '../src/deployment/node-facts.ts';
import { getActiveReleaseSha } from '../src/engine/layout.ts';
import { NODE_PROFILE_FILE } from '../src/node/policy/node-profile-contract.ts';
import { cachedCompilation } from './fixtures/compiled-binary.ts';
import { retainAnOlderRunner } from './fixtures/older-retained-runner.ts';
import { sourceDigest } from './fixtures/source-digest.ts';

const tempRoot = temporaryRoots();
const SDK_SRC_ROOT = path.resolve(import.meta.dir, '../..');
const DEVKIT_CLI_ENTRY = path.resolve(import.meta.dir, '../src/devkit-cli.ts');
const CANARY_SECRET = 'CANARY_SECRET_VALUE_9911';
const COMMAND_TIMEOUT_MS = 240_000;

let registry: PackageRegistry | undefined;

afterAll(() => registry?.close());

async function devkitBinaryName(): Promise<string> {
  const tree = await preparedTreeDigest(SDK_SRC_ROOT);
  if (tree !== null) {
    const digest = createHash('sha256')
      .update(
        ['devkit-cli', tree, Bun.version, process.platform, process.arch].join('\0'),
      )
      .digest('hex')
      .slice(0, 16);
    return `devkit-cli-${digest}`;
  }
  const digest = await sourceDigest(path.resolve(import.meta.dir, '../src'));
  return `devkit-cli-${digest}`;
}

async function buildCompiledDevkitBinary(destination: string): Promise<void> {
  await cachedCompilation({
    name: await devkitBinaryName(),
    destination,
    compileInto: async (staged) => {
      const compiled = await runProcess(
        [process.execPath, 'build', '--compile', DEVKIT_CLI_ENTRY, '--outfile', staged],
        SDK_SRC_ROOT,
        { timeoutMs: 180_000 },
      );
      if (compiled.exitCode !== 0) {
        throw new Error(
          `bun build --compile devkit failed (${compiled.exitCode}):\n${compiled.stderr}\n${compiled.stdout}`,
        );
      }
      await chmod(staged, 0o755);
    },
  });
}

const DECLARATION_SOURCE = `import path from 'node:path';
import {
  defineReleaseDeployConfig,
  defineReleaseProject,
} from 'stitchdevkit/release';

const projectRoot = path.resolve(import.meta.dir, '../..');

const project = defineReleaseProject({
  id: 'compiled-setup-demo',
  branch: 'main',
  deployment: { deploymentId: 'primary', environment: 'production' },
  environmentLink: '.env',
  verificationReportFile: 'runtime/verification.json',
  attemptReportFile: 'runtime/attempt.json',
  bootstrapSeedMarkerFile: 'runtime/bootstrap.json',
  stateDirectories: ['data', 'logs', 'runtime'],
  retainedReleases: 3,
  lockWaitSeconds: 60,
  environmentNames: { required: ['APP_SECRET'], ports: [] },
  productReleaseNotApplicable: 'compiled CLI setup fixture',
  availabilityMeasurementNotApplicable: 'compiled CLI setup fixture',
  runtimeErrorSignals: { errorLog: ['\\\\bReferenceError\\\\b'], combinedLog: [] },
  commands: {
    install: { executable: 'true', args: [] },
    gates: { executable: 'true', args: [] },
    build: { executable: 'bun', args: ['run', 'build'] },
  },
  componentCommands: {
    gates: {
      'app-gate': {
        executable: 'true',
        args: [],
        phase: 'validate',
        dependsOn: [],
      },
    },
    builds: {
      'app-build': { executable: 'bun', args: ['run', 'build'] },
    },
  },
  candidate: { ttlSeconds: 86400, identityFiles: ['package.json', 'bun.lock'] },
  processes: [
    {
      name: 'demo-api',
      cwd: '.',
      executable: 'dist/release.txt',
      outputs: ['dist'],
      stateRootEnv: [],
      logs: {
        out: 'logs/out.log',
        error: 'logs/error.log',
        combined: 'logs/combined.log',
      },
    },
  ],
  runtime: {
    id: 'compiled-demo-runtime',
    inspect: async () => ({
      name: 'bun',
      version: Bun.version,
      lockfileSha256: '0'.repeat(64),
    }),
    assertCurrent: async () => ({
      name: 'bun',
      version: Bun.version,
      lockfileSha256: '0'.repeat(64),
    }),
  },
  processSupervisor: {
    id: 'compiled-demo-supervisor',
    capabilities: { targetBindingHandoff: false },
    inspect: async (context) => {
      const stateFile = path.join(context.stateRoot, 'runtime/demo-processes.json');
      return (await Bun.file(stateFile).exists()) ? await Bun.file(stateFile).json() : {};
    },
    plan: async () => ({
      'demo-api': { action: 'reconcile', reason: 'target-binding-change' },
    }),
    activate: async (context, activation) => {
      const binding = activation.bindings['demo-api'];
      const previous = activation.before['demo-api'];
      const after = {
        'demo-api': {
          pid: previous?.pid ?? 100,
          restartCount: (previous?.restartCount ?? -1) + 1,
          startedAt: Date.now(),
          status: 'online',
          cwd: binding?.releaseRoot ?? '.',
          executable: \`\${binding?.releaseRoot ?? '.'}/dist/release.txt\`,
          releaseSha: binding?.sha,
          releaseRoot: binding?.releaseRoot,
          definitionCanonical: true,
        },
      };
      await Bun.write(
        path.join(context.stateRoot, 'runtime/demo-processes.json'),
        JSON.stringify(after),
      );
      if (!activation.sameRelease) await activation.switchCurrent();
      return {
        actions: activation.actions,
        after,
        observation: 'complete',
        operations: [
          { id: 'inspect', durationMs: 0 },
          { id: 'delete', durationMs: 0 },
          { id: 'start-reload', durationMs: 0 },
          { id: 'readback', durationMs: 0 },
          { id: 'save', durationMs: 0 },
        ],
        handoff: null,
      };
    },
    assertHealthy: async () => {},
  },
  probes: [
    {
      id: 'demo-ready',
      phase: 'post-activation',
      verify: async () => {},
    },
  ],
  recovery: {
    verificationFailure: {
      withoutDatabaseChanges: 'rollback',
      withDatabaseChanges: 'manual',
    },
  },
});

export const releaseDeployConfig = defineReleaseDeployConfig({
  project,
  projectRoot,
  artifactRoot: path.join(projectRoot, '.release-artifacts'),
  runnerEntrypoint: path.join(import.meta.dir, 'runner.ts'),
  componentGraph: {
    schemaVersion: 2,
    universalProbes: ['demo-ready'],
    components: [
      {
        id: 'app',
        inputs: ['src/**', 'package.json', 'bun.lock'],
        outputs: ['dist'],
        gates: ['app-gate'],
        builds: ['app-build'],
        processes: ['demo-api'],
        probes: [],
      },
    ],
  },
  transport: { default: 'local' },
});
`;

const SYSTEMD_RUN_STAND_IN = `#!/usr/bin/env bash
set -euo pipefail
unit=""
while [ $# -gt 0 ]; do
  case "$1" in
    --quiet|--collect|--property=*|--setenv=*) shift ;;
    --unit) unit="$2"; shift 2 ;;
    *) break ;;
  esac
done
[[ "$unit" == stitchdevkit-release-gc-* ]] && exit 0
exit 0
`;

describe('compiled devkit binary: setup, releases, argumentless rollback and env end-to-end', () => {
  test('compiled devkit completes first release via setup --local, lists releases, refuses rollback with 1 release, then auto-rolls back after release 2', async () => {
    const root = await realpath(await tempRoot('devkit-compiled-setup-'));
    const binDir = path.join(root, 'bin');
    const nodeRoot = path.join(root, 'node-root');
    const appsRoot = path.join(root, 'apps');
    const envRoot = path.join(root, 'etc-env');
    await mkdir(binDir, { recursive: true });

    const devkitBin = path.join(binDir, 'devkit');
    await buildCompiledDevkitBinary(devkitBin);
    const appsBin = path.join(binDir, 'apps');
    await writeFile(
      appsBin,
      `#!/usr/bin/env bash\nexec ${JSON.stringify(devkitBin)} apps "$@"\n`,
    );
    await chmod(appsBin, 0o755);
    const systemdRunBin = path.join(binDir, 'systemd-run');
    await writeFile(systemdRunBin, SYSTEMD_RUN_STAND_IN);
    await chmod(systemdRunBin, 0o755);

    // 1. Standalone compiled binary works outside any project (env canary + --help)
    const standaloneEnv = path.join(root, 'standalone.env');
    const standaloneSet = await runProcess(
      [
        devkitBin,
        'env',
        'set',
        `STANDALONE_SECRET=${CANARY_SECRET}`,
        '--file',
        standaloneEnv,
        '--json',
      ],
      root,
      { environmentWith: { CI: '1' } },
    );
    expect(standaloneSet.exitCode, standaloneSet.stderr).toBe(0);
    expect(standaloneSet.stdout).not.toContain(CANARY_SECRET);
    expect(standaloneSet.stderr).not.toContain(CANARY_SECRET);
    expect(DevkitEnvOutputSchema.parse(JSON.parse(standaloneSet.stdout)).schema).toBe(
      'devkit-env-set/v1',
    );
    expect((await stat(standaloneEnv)).mode & 0o777).toBe(0o600);

    // 2. Prepare clean node profile ONLY (no binding, no runtimeRoot, no bare repo, no env file)
    const policyDir = nodePolicyDirectory(nodeRoot);
    await mkdir(policyDir, { recursive: true });
    await writeFile(
      path.join(policyDir, NODE_PROFILE_FILE),
      `${JSON.stringify({ schema: 'node-profile/v1', appsRoot, envRoot })}\n`,
    );

    // 3. Install packed stitchdevkit into a clean project checkout
    const archive = await packedDevkit(path.join(root, 'archives'));
    registry = await startPackageRegistry({ archives: [archive] });
    const projectRoot = await installConsumer({
      directory: path.join(root, 'demo-app'),
      registry,
      installRoots: ['.'],
      files: {
        'package.json': `${JSON.stringify(
          {
            name: 'compiled-setup-demo',
            version: '1.0.0',
            private: true,
            type: 'module',
            scripts: {
              build: 'mkdir -p dist && cp src/app.ts dist/release.txt',
            },
            devDependencies: { stitchdevkit: archive.version },
          },
          null,
          2,
        )}\n`,
        'scripts/release/project-config.ts': DECLARATION_SOURCE,
        '.passport.json': `${JSON.stringify({
          schemaVersion: 1,
          identity: {
            project: 'compiled-setup-demo',
            repositoryId: 'example/compiled-setup-demo',
          },
        })}\n`,
        'src/app.ts': 'v1\n',
        '.gitignore': '.env\nnode_modules/\n.release-artifacts/\ndist/\n',
      },
    });
    const originDir = path.join(root, 'origin.git');
    await git(root, 'init', '--bare', originDir);
    await git(projectRoot, 'init', '-b', 'main');
    await git(projectRoot, 'remote', 'add', 'origin', originDir);
    await git(projectRoot, 'add', '-A');
    await commit(projectRoot, 'release 1');
    await git(projectRoot, 'push', '-u', 'origin', 'main');
    const sha1 = (
      await runProcess(['git', 'rev-parse', 'HEAD'], projectRoot)
    ).stdout.trim();

    const seedEnvFile = path.join(root, 'seed.env');
    await writeFile(seedEnvFile, `APP_SECRET=${CANARY_SECRET}\n`);

    const homeDir = path.join(root, 'home');
    const cliEnv: Record<string, string> = {
      [NODE_ROOT_ENVIRONMENT]: nodeRoot,
      HOME: homeDir,
      XDG_CONFIG_HOME: path.join(root, 'xdg-config'),
      PATH: `${binDir}:${Bun.env.PATH ?? ''}`,
      CI: '1',
      DEVKIT_RUNNER_ADMITTED: '1',
    };
    await mkdir(homeDir, { recursive: true });

    const runCompiled = (args: string[]) =>
      runProcess([devkitBin, ...args], projectRoot, {
        environmentWith: cliEnv,
        timeoutMs: COMMAND_TIMEOUT_MS,
        maxOutputBytes: 16 * 1024 * 1024,
      });

    // 4. First release in one command: `devkit setup --local --env-file ... --json`
    const setupRes = await runCompiled([
      'setup',
      '--local',
      '--env-file',
      seedEnvFile,
      '--json',
    ]);
    expect(
      setupRes.exitCode,
      `setup failed:\nstdout:\n${setupRes.stdout}\nstderr:\n${setupRes.stderr}`,
    ).toBe(0);
    expect(setupRes.stdout).not.toContain(CANARY_SECRET);
    expect(setupRes.stderr).not.toContain(CANARY_SECRET);
    const setupJson = DevkitSetupOutputSchema.parse(JSON.parse(setupRes.stdout));
    expect(setupJson.status).toBe('succeeded');
    expect(setupJson.activeSha).toBe(sha1);
    expect(setupJson.stages.map((s) => `${s.stage}:${s.status}`)).toEqual([
      'bind:succeeded',
      'first-host:succeeded',
      'env:succeeded',
      'deploy:succeeded',
    ]);

    const runtimeRoot = path.join(appsRoot, 'compiled-setup-demo-primary-production');
    const activeAfterSetup = await getActiveReleaseSha({
      currentLink: path.join(runtimeRoot, 'current'),
      releasesRoot: path.join(runtimeRoot, 'releases'),
    });
    expect(activeAfterSetup).toBe(sha1);
    expect(
      (await readFile(path.join(runtimeRoot, 'current/dist/release.txt'), 'utf8')).trim(),
    ).toBe('v1');

    // 5. `devkit releases --local --json` lists release 1 active, no previous rollback target
    const releases1 = await runCompiled(['releases', '--local', '--json']);
    expect(releases1.exitCode, releases1.stderr).toBe(0);
    const parsedReleases1 = DevkitReleasesOutputSchema.parse(
      JSON.parse(releases1.stdout),
    );
    expect(parsedReleases1.activeSha).toBe(sha1);
    expect(parsedReleases1.previousRollbackSha).toBeNull();
    expect(parsedReleases1.releases).toHaveLength(1);
    expect(parsedReleases1.releases[0]?.status).toBe('active');

    // 6. `devkit rollback --local --json` (NO SHA!) refuses cleanly when only 1 release exists
    const rollbackRefused = await runCompiled(['rollback', '--local', '--json']);
    expect(rollbackRefused.exitCode).toBe(1);
    const refusedJson = DevkitRollbackOutputSchema.parse(
      JSON.parse(rollbackRefused.stdout),
    );
    expect(refusedJson.status).toBe('refused');
    expect(refusedJson.code).toBe('rollback-no-previous-release');
    expect(refusedJson.nextCommand).toBe('devkit releases');

    // 7. Commit 2 and `devkit deploy --local --json`
    await writeFile(path.join(projectRoot, 'src/app.ts'), 'v2\n');
    await git(projectRoot, 'add', 'src/app.ts');
    await commit(projectRoot, 'release 2');
    await git(projectRoot, 'push', 'origin', 'main');
    const sha2 = (
      await runProcess(['git', 'rev-parse', 'HEAD'], projectRoot)
    ).stdout.trim();
    expect(sha2).not.toBe(sha1);

    const deploy2 = await runCompiled(['deploy', '--local', '--json']);
    expect(
      deploy2.exitCode,
      `deploy 2 failed:\nstdout:\n${deploy2.stdout}\nstderr:\n${deploy2.stderr}`,
    ).toBe(0);
    expect(
      (await readFile(path.join(runtimeRoot, 'current/dist/release.txt'), 'utf8')).trim(),
    ).toBe('v2');

    // 8. `devkit releases --local --json` now reports sha2 active and sha1 as previousRollbackSha
    const releases2 = await runCompiled(['releases', '--local', '--json']);
    expect(releases2.exitCode, releases2.stderr).toBe(0);
    const parsedReleases2 = DevkitReleasesOutputSchema.parse(
      JSON.parse(releases2.stdout),
    );
    expect(parsedReleases2.activeSha).toBe(sha2);
    expect(parsedReleases2.previousRollbackSha).toBe(sha1);
    expect(parsedReleases2.releases).toHaveLength(2);
    expect(
      parsedReleases2.releases.find((entry) => entry.sha === sha1)?.rollbackCapable,
    ).toBe(true);

    // 9. `devkit rollback --local --json` WITHOUT SHA automatically rolls back to sha1, led by this
    //    DevKit even though the runner sha1 retained belongs to an older one that cannot read the node.
    const olderRunnerStarted = await retainAnOlderRunner(runtimeRoot, sha1);
    const rollbackAuto = await runCompiled(['rollback', '--local', '--json']);
    expect(
      rollbackAuto.exitCode,
      `auto rollback failed:\nstdout:\n${rollbackAuto.stdout}\nstderr:\n${rollbackAuto.stderr}`,
    ).toBe(0);
    const autoJson = DevkitRollbackOutputSchema.parse(JSON.parse(rollbackAuto.stdout));
    expect(autoJson.status).toBe('succeeded');
    expect(autoJson.selectedAutomatically).toBe(true);
    expect(autoJson.activeSha).toBe(sha2);
    expect(autoJson.targetSha).toBe(sha1);
    expect(await Bun.file(olderRunnerStarted).exists()).toBeFalse();

    const activeAfterRollback = await getActiveReleaseSha({
      currentLink: path.join(runtimeRoot, 'current'),
      releasesRoot: path.join(runtimeRoot, 'releases'),
    });
    expect(activeAfterRollback).toBe(sha1);
    expect(
      (await readFile(path.join(runtimeRoot, 'current/dist/release.txt'), 'utf8')).trim(),
    ).toBe('v1');

    // 10. `devkit env list --local --json` and `diff` verify APP_SECRET without leaking value
    const envList = await runCompiled(['env', 'list', '--local', '--json']);
    expect(envList.exitCode, envList.stderr).toBe(0);
    expect(envList.stdout).not.toContain(CANARY_SECRET);
    expect(envList.stderr).not.toContain(CANARY_SECRET);
    const envListJson = DevkitEnvOutputSchema.parse(JSON.parse(envList.stdout));
    expect(envListJson.schema).toBe('devkit-env-list/v1');
    if (envListJson.schema === 'devkit-env-list/v1') {
      expect(envListJson.keys).toEqual(['APP_SECRET']);
    }

    // Clean any residual local deploy staging directories owned by child
    await rm(path.join(projectRoot, '.release-artifacts'), {
      recursive: true,
      force: true,
    });
  }, 300_000);
});
