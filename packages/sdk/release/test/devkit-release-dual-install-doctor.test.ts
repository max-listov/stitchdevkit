import { describe, expect, test } from 'bun:test';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitVersion } from '../../src/devkit-version.ts';
import { doctorConsumer } from '../../src/doctor.ts';
import { verifySelf } from '../../src/index.ts';
import { CURRENT_PACKAGE_SUPPLY } from '../../src/package-supply-contract.ts';
import { runDevkitRelease } from '../src/runner/release-runner-bin.ts';

const tempRoot = temporaryRoots();
const RELEASE_INDEX = path.resolve(import.meta.dir, '../src/index.ts');
const RELEASE_CLI = path.resolve(import.meta.dir, '../src/runner/release-runner-cli.ts');
const VALID_INTEGRITY =
  'sha512-IYmmqSV13A2xotmJHbOkwh8/sIzK/ZzVsDxoSJL7lSr8I4JMCMLopR4rCJJzVKo8IyK8OU1lXUiQjBT35DiijQ==';

async function installSyntheticBoundary(boundaryDir: string, version: string) {
  const devkitDir = path.join(boundaryDir, 'node_modules/stitchdevkit');
  await mkdir(path.join(devkitDir, 'lib'), { recursive: true });
  await writeFile(
    path.join(devkitDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'stitchdevkit',
        version,
        type: 'module',
        exports: { '.': './index.js', './release': './release.js' },
        devkitSupply: CURRENT_PACKAGE_SUPPLY,
        dependencies: { 'sample-sdk-dep': '1.0.0' },
        peerDependencies: { zod: '^4.6.7' },
        entrypoints: { update: './lib/entrypoints/update.js' },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(devkitDir, 'index.js'), 'export const ok = true;\n');
  await writeFile(
    path.join(devkitDir, 'release.js'),
    'export async function runReleaseProjectCommand() {}\n',
  );
  await writeFile(
    path.join(devkitDir, 'lib/package-imports.json'),
    `${JSON.stringify(
      {
        schema: 'devkit-package-imports/v1',
        imports: { 'sample-sdk-dep': ['sample-sdk-dep'], zod: ['zod'] },
      },
      null,
      2,
    )}\n`,
  );
  const supportDeps: readonly (readonly [string, string])[] = [
    ['sample-sdk-dep', '1.0.0'],
    ['zod', '4.6.7'],
  ];
  for (const [name, pkgVersion] of supportDeps) {
    const dir = path.join(boundaryDir, 'node_modules', name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'package.json'),
      `${JSON.stringify({ name, version: pkgVersion, type: 'module', exports: { '.': './index.js' } }, null, 2)}\n`,
    );
    await writeFile(path.join(dir, 'index.js'), 'export const ok = true;\n');
  }
}

function makeLockfile(
  name: string,
  version: string,
  section: 'dependencies' | 'devDependencies',
) {
  return `${JSON.stringify(
    {
      lockfileVersion: 2,
      configVersion: 1,
      workspaces: {
        '': {
          name,
          dependencies: {
            zod: '^4.6.7',
            ...(section === 'dependencies' ? { stitchdevkit: version } : {}),
          },
          ...(section === 'devDependencies'
            ? { devDependencies: { stitchdevkit: version } }
            : {}),
        },
      },
      packages: {
        stitchdevkit: [
          `stitchdevkit@${version}`,
          '',
          {
            dependencies: { 'sample-sdk-dep': '1.0.0' },
            peerDependencies: { zod: '^4.6.7' },
          },
          VALID_INTEGRITY,
        ],
        'sample-sdk-dep': ['sample-sdk-dep@1.0.0', '', {}, VALID_INTEGRITY],
        zod: ['zod@4.6.7', '', {}, VALID_INTEGRITY],
      },
    },
    null,
    2,
  )}\n`;
}

describe('dual-install devkit-release consumer layout and doctor', () => {
  test('dual-install repo without runner.ts passes devkit-release explain, check and devkit-doctor (verified: ready), and refuses runner.ts or missing release:prepare', async () => {
    const version = devkitVersion();
    const root = await tempRoot('devkit-dual-install-doctor-');
    const releaseDir = path.join(root, 'scripts/release');
    await mkdir(releaseDir, { recursive: true });
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, '.devkit'), { recursive: true });

    const rootScripts = {
      check: 'bun -e 0',
      test: 'bun -e 0',
      build: 'bun -e 0',
      'quality:check': 'bun -e 0',
      gate: 'bun run check && bun run test',
      'release:prepare': 'bun -e 0',
      'release:check': 'bun run release:prepare && devkit-release check',
      deploy: 'bun run release:prepare && devkit-release deploy',
      'devkit:verify': 'devkit-verify --gate .',
    };
    const rootPackage = {
      name: 'dual-install-app',
      version: '1.0.0',
      private: true,
      type: 'module',
      packageManager: `bun@${Bun.version}`,
      scripts: rootScripts,
      dependencies: { zod: '^4.6.7' },
      devDependencies: { stitchdevkit: version },
    };
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify(rootPackage, null, 2)}\n`,
    );
    await writeFile(
      path.join(root, 'bun.lock'),
      makeLockfile('dual-install-app', version, 'devDependencies'),
    );
    await installSyntheticBoundary(root, version);

    await writeFile(
      path.join(releaseDir, 'package.json'),
      `${JSON.stringify(
        {
          name: 'dual-install-release',
          private: true,
          type: 'module',
          dependencies: { zod: '^4.6.7', stitchdevkit: version },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(releaseDir, 'bun.lock'),
      makeLockfile('dual-install-release', version, 'dependencies'),
    );
    await installSyntheticBoundary(releaseDir, version);

    await writeFile(
      path.join(root, '.gitignore'),
      'node_modules/\nscripts/release/node_modules/\n.devkit/gates.json\n',
    );
    await writeFile(path.join(root, 'src/index.ts'), 'export const ok = true;\n');
    await writeFile(
      path.join(root, '.devkit/gate.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          commands: ['bun run check'],
          impact: { excludedPaths: [] },
          attestationPath: '.devkit/gates.json',
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(root, '.passport.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          identity: { project: 'dual-install-app', repositoryId: 'owner/dual-app' },
          domain: {
            sites: [
              {
                domain: 'dual.example.invalid',
                environment: 'production',
                target: 'dual-install-app',
                port: 3_000,
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(releaseDir, 'project-config.ts'),
      [
        "import path from 'node:path';",
        `import { defineManagedApplicationRelease, defineReleaseDeployConfig } from ${JSON.stringify(RELEASE_INDEX)};`,
        'const projectRoot = path.resolve(import.meta.dir, "../..");',
        'const managed = defineManagedApplicationRelease({',
        '  application: {',
        "    id: 'dual-install-app',",
        "    entrypoint: 'dist/index.js',",
        "    inputs: ['src/**'],",
        "    outputs: ['dist'],",
        "    scripts: { check: 'check', test: 'test', build: 'build' },",
        '    resourceBudget: { memoryMb: 256, cpuPercent: 100 },',
        '    roles: [',
        "      { id: 'dual-install-app', entrypoint: 'dist/index.js', portEnvironmentName: 'PORT' },",
        '    ],',
        '    runtime: {',
        "      mode: 'pm2',",
        "      runtimeRoot: '/srv/dual-install-app',",
        "      environmentFile: '/etc/dual-install-app/prod.env',",
        '    },',
        '    routes: [',
        "      { id: 'web', targetId: 'dual-install-app', tls: { owner: 'none' } },",
        '    ],',
        '  },',
        '  project: {',
        "    branch: 'main',",
        "    sshHost: 'prod.example.invalid',",
        "    repositoryRoot: '/srv/dual-install-app/repo.git',",
        "    stateDirectories: ['logs', 'runtime'],",
        "    candidate: { identityFiles: ['bun.lock', 'scripts/release/bun.lock'] },",
        "    productReleaseNotApplicable: 'fixture without product version',",
        "    availabilityMeasurementNotApplicable: 'fixture without public probe',",
        "    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\\\bReferenceError\\\\b'] },",
        '    commands: {',
        "      install: { executable: 'bun', args: ['-e', '0'] },",
        '    },',
        '  },',
        '  readiness: { verify: async () => undefined },',
        '});',
        'export const releaseDeployConfig = defineReleaseDeployConfig({',
        '  project: managed.project,',
        '  projectRoot,',
        '  artifactRoot: path.join(projectRoot, ".release-artifacts"),',
        '  runnerEntrypoint: path.join(import.meta.dir, "runner.ts"),',
        '  componentGraph: managed.componentGraph,',
        "  transport: { default: 'direct' },",
        '});',
        '',
      ].join('\n'),
    );

    for (const args of [
      ['init', '-b', 'main'],
      ['config', 'user.name', 'Test'],
      ['config', 'user.email', 'test@example.invalid'],
      ['add', '-A'],
      ['commit', '-m', 'init'],
    ]) {
      const git = await runProcess(['git', ...args], root);
      expect(git.exitCode).toBe(0);
    }

    const releaseDevkitRoot = await realpath(
      path.join(releaseDir, 'node_modules/stitchdevkit'),
    );
    await runDevkitRelease({
      cwd: root,
      program: RELEASE_CLI,
      args: ['explain'],
      devkit: { packageRoot: releaseDevkitRoot, version },
    });
    await runDevkitRelease({
      cwd: root,
      program: RELEASE_CLI,
      args: ['check'],
      devkit: { packageRoot: releaseDevkitRoot, version },
    });

    await verifySelf({ root });
    const doctorReady = await doctorConsumer({
      root,
      ownerFile: { environment: { HOME: root } },
    });
    expect(doctorReady.state).toBe('verified');
    expect(doctorReady.ready).toBe(true);
    expect(doctorReady.checks).toContainEqual(
      expect.objectContaining({ id: 'layout', status: 'passed' }),
    );
    expect(
      doctorReady.checks.find(
        (check) =>
          check.id === 'layout-release-engine-partial' ||
          check.id === 'layout-release-check-command',
      ),
    ).toBeUndefined();

    // Negative control 1: leftover scripts/release/runner.ts fails doctor layout check.
    await writeFile(path.join(releaseDir, 'runner.ts'), '// leftover runner\n');
    const doctorWithRunner = await doctorConsumer({
      root,
      ownerFile: { environment: { HOME: root } },
    });
    expect(doctorWithRunner.ready).toBe(false);
    expect(doctorWithRunner.checks).toContainEqual(
      expect.objectContaining({
        id: 'layout-release-engine-partial',
        status: 'failed',
        blocking: true,
        detail: expect.stringContaining('no scripts/release/runner.ts'),
      }),
    );
    await rm(path.join(releaseDir, 'runner.ts'));

    // Negative control 2: removing release:prepare while scripts/release/package.json exists fails doctor layout check.
    const { 'release:prepare': _droppedPrepare, ...scriptsWithoutPrepare } = rootScripts;
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify({ ...rootPackage, scripts: scriptsWithoutPrepare }, null, 2)}\n`,
    );
    const doctorWithoutPrepare = await doctorConsumer({
      root,
      ownerFile: { environment: { HOME: root } },
    });
    expect(doctorWithoutPrepare.ready).toBe(false);
    expect(doctorWithoutPrepare.checks).toContainEqual(
      expect.objectContaining({
        id: 'layout-release-engine-partial',
        status: 'failed',
        blocking: true,
        detail: expect.stringContaining('release:prepare'),
      }),
    );
  }, 120_000);
});
