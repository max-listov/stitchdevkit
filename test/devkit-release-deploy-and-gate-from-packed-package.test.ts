import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { writeNodeSettings } from '../packages/sdk/release/test/fixtures/node-settings.ts';
import { NODE_ROOT_ENVIRONMENT } from '../packages/sdk/src/node-target-root.ts';
import { commit, git } from './fixtures/git.ts';
import {
  type PackageRegistry,
  type PackedArchive,
  startPackageRegistry,
} from './fixtures/package-registry.ts';
import {
  consumerBin,
  consumerEnvironment,
  installConsumer,
  packedDevkit,
  parseJsonOutput,
} from './fixtures/packed-consumer.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * `devkit release gate`, `devkit verify --gate`, `devkit deploy --local` and
 * `devkit release deploy --local` executed strictly as real child processes from the packed
 * `stitchdevkit` archive (`node_modules/.bin/devkit`), without importing release-engine functions
 * in-process. Proves gate attestation, component gate execution, build, activation, verification,
 * and fail-closed refusal when a declared gate or declaration breaks.
 */

const temp = temporaryRoots({ lifetime: 'file' });
const COMMAND_TIMEOUT_MS = 240_000;

const SetupOutputSchema = z
  .object({
    schema: z.literal('devkit-setup/v1'),
    status: z.enum(['succeeded', 'failed']),
    activeSha: z.string().nullable(),
  })
  .loose();

const GateAttestationSchema = z
  .object({
    schemaVersion: z.literal(3),
    devkitVersion: z.string().min(1),
    commands: z.array(z.string().min(1)).min(1),
    results: z.array(
      z.object({ command: z.string(), exitCode: z.number().int() }).loose(),
    ),
    attestationDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .loose();

const VerificationReportSchema = z
  .object({
    sha: z.string().regex(/^[0-9a-f]{40}$/u),
    processes: z.record(z.string(), z.literal('online')),
    probes: z.record(z.string(), z.enum(['passed', 'optional-disabled'])),
  })
  .loose();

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

function declarationSource(stepsFile: string): string {
  return `import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { defineReleaseDeployConfig, defineReleaseProject } from 'stitchdevkit/release';

const projectRoot = path.resolve(import.meta.dir, '../..');

const project = defineReleaseProject({
  id: 'shop',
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
  productReleaseNotApplicable: 'packed deploy acceptance fixture',
  availabilityMeasurementNotApplicable: 'packed deploy acceptance fixture',
  runtimeErrorSignals: { errorLog: ['\\\\bReferenceError\\\\b'], combinedLog: [] },
  commands: {
    install: { executable: 'bun', args: ['-e', '0'] },
    gates: { executable: 'bun', args: ['run', 'check'] },
    build: { executable: 'bun', args: ['run', 'build'] },
  },
  componentCommands: {
    gates: { 'app-gate': { executable: 'bun', args: ['run', 'check'], phase: 'validate', dependsOn: [] } },
    builds: { 'app-build': { executable: 'bun', args: ['run', 'build'] } },
  },
  candidate: { ttlSeconds: 86400, identityFiles: ['package.json', 'bun.lock'] },
  processes: [
    {
      name: 'storefront',
      cwd: '.',
      executable: 'dist/release.txt',
      outputs: ['dist'],
      stateRootEnv: [],
      logs: { out: 'logs/out.log', error: 'logs/error.log', combined: 'logs/combined.log' },
    },
  ],
  runtime: {
    id: 'packed-demo-runtime',
    inspect: async () => ({ name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) }),
    assertCurrent: async () => ({ name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) }),
  },
  processSupervisor: {
    id: 'packed-demo-supervisor',
    capabilities: { targetBindingHandoff: false },
    inspect: async (context) => {
      const stateFile = path.join(context.stateRoot, 'runtime/demo-processes.json');
      return (await Bun.file(stateFile).exists()) ? await Bun.file(stateFile).json() : {};
    },
    plan: async () => ({ storefront: { action: 'reconcile', reason: 'target-binding-change' } }),
    activate: async (context, activation) => {
      const binding = activation.bindings.storefront;
      const previous = activation.before.storefront;
      const after = {
        storefront: {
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
      await Bun.write(path.join(context.stateRoot, 'runtime/demo-processes.json'), JSON.stringify(after));
      if (!activation.sameRelease) await activation.switchCurrent();
      appendFileSync(${JSON.stringify(stepsFile)}, \`activate:\${binding?.sha ?? ''}\\n\`);
      return {
        actions: activation.actions,
        after,
        observation: 'complete',
        operations: ['inspect', 'delete', 'start-reload', 'readback', 'save'].map((id) => ({ id, durationMs: 0 })),
        handoff: null,
      };
    },
    assertHealthy: async () => {},
  },
  probes: [
    {
      id: 'storefront-ready',
      phase: 'post-activation',
      verify: async (context) => {
        const marker = (await Bun.file(path.join(context.releaseRoot, 'dist/release.txt')).text()).trim();
        if (!marker) throw new Error('release output missing');
        appendFileSync(${JSON.stringify(stepsFile)}, \`probe:\${marker}\\n\`);
      },
    },
  ],
  recovery: { verificationFailure: { withoutDatabaseChanges: 'rollback', withDatabaseChanges: 'manual' } },
});

export const releaseDeployConfig = defineReleaseDeployConfig({
  project,
  projectRoot,
  artifactRoot: path.join(projectRoot, '.release-artifacts'),
  runnerEntrypoint: path.join(import.meta.dir, 'runner.ts'),
  componentGraph: {
    schemaVersion: 2,
    universalProbes: ['storefront-ready'],
    components: [
      {
        id: 'app',
        inputs: ['src/**', 'scripts/check.ts', 'package.json', 'bun.lock'],
        outputs: ['dist'],
        gates: ['app-gate'],
        builds: ['app-build'],
        processes: ['storefront'],
        probes: [],
      },
    ],
  },
  transport: { default: 'local' },
});
`;
}

let root = '';
let archive: PackedArchive;
let registry: PackageRegistry;
let consumer = '';
let runtimeRoot = '';
let seedEnvFile = '';
let stepsFile = '';
let environment: Record<string, string> = {};

async function runPackedDevkit(args: readonly string[]) {
  return runProcess([consumerBin(consumer, 'devkit'), ...args], consumer, {
    environment,
    timeoutMs: COMMAND_TIMEOUT_MS,
    maxOutputBytes: 16 * 1024 * 1024,
  });
}

async function headSha(): Promise<string> {
  return (await runProcess(['git', 'rev-parse', 'HEAD'], consumer)).stdout.trim();
}

async function activeReleaseSha(): Promise<string> {
  return path.basename(await realpath(path.join(runtimeRoot, 'current')));
}

async function activeReleaseMarker(): Promise<string> {
  return (
    await readFile(path.join(runtimeRoot, 'current/dist/release.txt'), 'utf8')
  ).trim();
}

async function commitAndPush(
  files: Readonly<Record<string, string>>,
  message: string,
): Promise<string> {
  for (const [relative, contents] of Object.entries(files)) {
    const file = path.join(consumer, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  await git(consumer, 'add', ...Object.keys(files));
  await commit(consumer, message);
  await git(consumer, 'push', 'origin', 'main');
  return headSha();
}

beforeAll(async () => {
  root = await realpath(await temp('devkit-deploy-packed-'));
  archive = await packedDevkit(path.join(root, 'archives'));
  registry = await startPackageRegistry({ archives: [archive] });

  const binDir = path.join(root, 'bin');
  const nodeRoot = path.join(root, 'node-root');
  const appsRoot = path.join(root, 'apps');
  const envRoot = path.join(root, 'etc-env');
  const homeDir = path.join(root, 'home');
  stepsFile = path.join(root, 'steps.log');
  await mkdir(binDir, { recursive: true });
  await mkdir(path.join(nodeRoot, 'etc/stitchdevkit'), { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await writeNodeSettings(path.join(nodeRoot, 'etc/stitchdevkit'), {
    'apps-root': appsRoot,
    'env-root': envRoot,
  });

  consumer = await installConsumer({
    directory: path.join(root, 'shop'),
    registry,
    installRoots: ['.'],
    files: {
      'package.json': `${JSON.stringify(
        {
          name: 'shop',
          version: '1.0.0',
          private: true,
          type: 'module',
          scripts: {
            check: 'bun scripts/check.ts',
            build: 'bun scripts/build.ts',
          },
          devDependencies: { stitchdevkit: archive.version },
        },
        null,
        2,
      )}\n`,
      'scripts/check.ts': [
        "import { appendFileSync, readFileSync } from 'node:fs';",
        `appendFileSync(${JSON.stringify(stepsFile)}, 'gate\\n');`,
        "const content = readFileSync('src/app.ts', 'utf8');",
        "if (content.includes('BROKEN_GATE')) {",
        "  console.error('declared gate refused BROKEN_GATE');",
        '  process.exit(1);',
        '}',
        '',
      ].join('\n'),
      'scripts/build.ts': [
        "import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
        "mkdirSync('dist', { recursive: true });",
        "const marker = readFileSync('src/app.ts', 'utf8').trim();",
        "writeFileSync('dist/release.txt', marker);",
        `appendFileSync(${JSON.stringify(stepsFile)}, \`build:\${marker}\\n\`);`,
        '',
      ].join('\n'),
      'scripts/release/project-config.ts': declarationSource(stepsFile),
      '.devkit/gate.json': `${JSON.stringify({
        schemaVersion: 1,
        commands: ['bun run check'],
        impact: { excludedPaths: [] },
        attestationPath: '.devkit/gates.json',
      })}\n`,
      '.passport.json': `${JSON.stringify({
        schemaVersion: 1,
        identity: { project: 'shop', repositoryId: 'example/shop' },
      })}\n`,
      'src/app.ts': 'v1\n',
      '.gitignore':
        '.env\nnode_modules/\n.devkit/gates.json\n.release-artifacts/\ndist/\n',
    },
  });

  const packedDevkitBin = consumerBin(consumer, 'devkit');
  const appsBin = path.join(binDir, 'apps');
  await writeFile(
    appsBin,
    `#!/usr/bin/env bash\nexec ${JSON.stringify(packedDevkitBin)} apps "$@"\n`,
  );
  await chmod(appsBin, 0o755);
  const systemdRunBin = path.join(binDir, 'systemd-run');
  await writeFile(systemdRunBin, SYSTEMD_RUN_STAND_IN);
  await chmod(systemdRunBin, 0o755);

  const originDir = path.join(root, 'origin.git');
  await git(root, 'init', '--bare', originDir);
  await git(consumer, 'init', '-b', 'main');
  await git(consumer, 'remote', 'add', 'origin', originDir);
  await git(consumer, 'add', '-A');
  await commit(consumer, 'release 1');
  await git(consumer, 'push', '-u', 'origin', 'main');

  seedEnvFile = path.join(root, 'seed.env');
  await writeFile(seedEnvFile, 'APP_SECRET=packed-deploy-secret\n');
  runtimeRoot = path.join(appsRoot, 'shop-primary-production');

  environment = await consumerEnvironment({
    home: homeDir,
    nodeRoot,
    ownerTimeZone: 'UTC',
    extra: {
      [NODE_ROOT_ENVIRONMENT]: nodeRoot,
      XDG_CONFIG_HOME: path.join(root, 'xdg-config'),
      PATH: `${binDir}:${Bun.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`,
      CI: '1',
      DEVKIT_RUNNER_ADMITTED: '1',
    },
  });
}, 300_000);

afterAll(async () => {
  registry?.close();
  if (consumer) {
    await rm(path.join(consumer, '.release-artifacts'), { recursive: true, force: true });
  }
});

describe('packed devkit gate and deploy commands in a consumer checkout', () => {
  test('devkit verify --gate and devkit release gate --local execute declared gates and reject a broken gate', async () => {
    await writeFile(stepsFile, '');
    const attested = await runPackedDevkit(['verify', '--gate', '.']);
    expect(
      attested.exitCode,
      `verify --gate failed:\n${attested.stderr}\n${attested.stdout}`,
    ).toBe(0);
    const attestation = GateAttestationSchema.parse(
      JSON.parse(await readFile(path.join(consumer, '.devkit/gates.json'), 'utf8')),
    );
    expect(attestation.devkitVersion).toBe(archive.version);
    expect(attestation.commands).toEqual(['bun run check']);
    expect(attestation.results).toEqual([
      expect.objectContaining({ command: 'bun run check', exitCode: 0 }),
    ]);
    expect((await readFile(stepsFile, 'utf8')).trim().split('\n')).toEqual(['gate']);

    await writeFile(stepsFile, '');
    const releaseGate = await runPackedDevkit(['release', 'gate', '--local']);
    expect(
      releaseGate.exitCode,
      `release gate --local failed:\n${releaseGate.stderr}\n${releaseGate.stdout}`,
    ).toBe(0);
    expect((await readFile(stepsFile, 'utf8')).trim().split('\n')).toEqual(['gate']);

    /* Negative control: a failing declared gate must exit non-zero in both gate paths. */
    await writeFile(path.join(consumer, 'src/app.ts'), 'BROKEN_GATE\n');
    try {
      const brokenReleaseGate = await runPackedDevkit(['release', 'gate', '--local']);
      expect(brokenReleaseGate.exitCode).not.toBe(0);
      expect(`${brokenReleaseGate.stdout}\n${brokenReleaseGate.stderr}`).toContain(
        'BROKEN_GATE',
      );

      const brokenVerify = await runPackedDevkit(['verify', '--gate', '.']);
      expect(brokenVerify.exitCode).not.toBe(0);
    } finally {
      await writeFile(path.join(consumer, 'src/app.ts'), 'v1\n');
    }
  }, 300_000);

  test('devkit deploy --local and devkit release deploy --local build, activate, verify, and refuse broken gates or declarations without activating', async () => {
    const sha1 = await headSha();
    await writeFile(stepsFile, '');

    const setup = await runPackedDevkit([
      'setup',
      '--local',
      '--env-file',
      seedEnvFile,
      '--json',
    ]);
    expect(
      setup.exitCode,
      `setup --local failed:\nstdout:\n${setup.stdout}\nstderr:\n${setup.stderr}`,
    ).toBe(0);
    const setupJson = SetupOutputSchema.parse(
      parseJsonOutput(['devkit', 'setup'], setup.stdout),
    );
    expect(setupJson.status).toBe('succeeded');
    expect(setupJson.activeSha).toBe(sha1);
    expect(await activeReleaseSha()).toBe(sha1);
    expect(await activeReleaseMarker()).toBe('v1');

    /* Release 2 via top-level `devkit deploy --local --json`. */
    const sha2 = await commitAndPush({ 'src/app.ts': 'v2\n' }, 'release 2');
    await writeFile(stepsFile, '');
    const deploy2 = await runPackedDevkit(['deploy', '--local', '--json']);
    expect(
      deploy2.exitCode,
      `deploy --local failed:\nstdout:\n${deploy2.stdout}\nstderr:\n${deploy2.stderr}`,
    ).toBe(0);
    expect(await activeReleaseSha()).toBe(sha2);
    expect(await activeReleaseMarker()).toBe('v2');
    const verification2 = VerificationReportSchema.parse(
      JSON.parse(
        await readFile(path.join(runtimeRoot, 'state/runtime/verification.json'), 'utf8'),
      ),
    );
    expect(verification2.sha).toBe(sha2);
    expect(verification2.processes).toEqual({ storefront: 'online' });
    expect(verification2.probes).toEqual({ 'storefront-ready': 'passed' });
    const steps2 = (await readFile(stepsFile, 'utf8')).trim().split('\n');
    expect(steps2).toContain('gate');
    expect(steps2).toContain('build:v2');
    expect(steps2).toContain(`activate:${sha2}`);
    expect(steps2).toContain('probe:v2');

    /* Release 3 via `devkit release deploy --local --json`. */
    const sha3 = await commitAndPush({ 'src/app.ts': 'v3\n' }, 'release 3');
    const deploy3 = await runPackedDevkit(['release', 'deploy', '--local', '--json']);
    expect(
      deploy3.exitCode,
      `release deploy --local failed:\nstdout:\n${deploy3.stdout}\nstderr:\n${deploy3.stderr}`,
    ).toBe(0);
    expect(await activeReleaseSha()).toBe(sha3);
    expect(await activeReleaseMarker()).toBe('v3');

    /* Negative control 1: a broken gate refuses deploy and keeps sha3 active. */
    const sha4 = await commitAndPush({ 'src/app.ts': 'BROKEN_GATE\n' }, 'broken gate');
    const failedGateDeploy = await runPackedDevkit(['deploy', '--local', '--json']);
    expect(failedGateDeploy.exitCode).not.toBe(0);
    expect(await activeReleaseSha()).toBe(sha3);
    expect(await activeReleaseSha()).not.toBe(sha4);
    expect(await activeReleaseMarker()).toBe('v3');

    /* Negative control 2: a broken declaration refuses deploy and keeps sha3 active. */
    const validDeclaration = declarationSource(stepsFile);
    await commitAndPush(
      {
        'src/app.ts': 'v5\n',
        'scripts/release/project-config.ts': 'export const notADeclaration = 42;\n',
      },
      'broken declaration',
    );
    try {
      const failedDeclarationDeploy = await runPackedDevkit([
        'deploy',
        '--local',
        '--json',
      ]);
      expect(failedDeclarationDeploy.exitCode).not.toBe(0);
      expect(await activeReleaseSha()).toBe(sha3);
      expect(await activeReleaseMarker()).toBe('v3');
    } finally {
      await commitAndPush(
        {
          'src/app.ts': 'v3\n',
          'scripts/release/project-config.ts': validDeclaration,
        },
        'restore valid declaration',
      );
    }
  }, 300_000);
});
