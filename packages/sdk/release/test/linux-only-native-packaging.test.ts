import { describe, expect, test } from 'bun:test';
import { cp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { targetsRequireDarwinNative } from '../../src/darwin-native-targets.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import { previewPackage } from '../../src/package-preview-add.ts';
import { runPackagePreviewCli } from '../../src/package-preview-cli.ts';
import { buildReleaseArtifact } from '../src/artifact/bundle.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { assertReleaseConfigurationCommitted } from '../src/release/configuration-commit.ts';
import { runPreDeployChecks } from '../src/runner/pre-deploy-check.ts';
import { releaseRunnerProgram } from '../src/runner/release-runner-program.ts';
import { buildRuntimeProgram, verifyRuntimeProgram } from '../src/runtime/artifact.ts';
import { hostedRunnerDigest } from '../src/transports/gate-evidence.ts';
import { portableVariant } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();
const SOURCE = { commit: 'd'.repeat(40), dirty: false };

async function initGitRepo(root: string): Promise<string> {
  await requireProcess(['git', 'init', '-b', 'main'], root);
  await requireProcess(['git', 'config', 'user.email', 'test@example.invalid'], root);
  await requireProcess(['git', 'config', 'user.name', 'Test'], root);
  await requireProcess(['git', 'add', '.'], root);
  await requireProcess(['git', 'commit', '-m', 'init'], root);
  return (await requireProcess(['git', 'rev-parse', 'HEAD'], root)).trim();
}

/**
 * Copy the installed StitchKit into `projectRoot/node_modules/stitchkit` and strip its Darwin
 * `.node` addons so `native-assets.json` carries `{ assets: {} }`, reproducing a Linux-packed
 * preview tarball.
 */
async function installLinuxOnlyStitchkit(projectRoot: string): Promise<void> {
  const sourceStitchkit = path.dirname(
    Bun.resolveSync('stitchkit/package.json', import.meta.dir),
  );
  const sourceZod = path.dirname(Bun.resolveSync('zod/package.json', import.meta.dir));
  const nodeModules = path.join(projectRoot, 'node_modules');
  const destination = path.join(nodeModules, 'stitchkit');
  await mkdir(nodeModules, { recursive: true });
  await symlink(sourceZod, path.join(nodeModules, 'zod'));
  await cp(sourceStitchkit, destination, { recursive: true });
  await rm(path.join(destination, 'native'), { recursive: true, force: true });
  await writeFile(
    path.join(destination, 'native-assets.json'),
    `${JSON.stringify(
      {
        formatVersion: 2,
        loader: 'darwin-native.cjs',
        assets: {},
      },
      null,
      2,
    )}\n`,
  );
}

function projectWithTargets(targets: string[], target: string) {
  return portableVariant({
    database: undefined,
    productRelease: {
      target,
      unit: {
        id: 'example-service',
        kind: 'application',
        manifest: 'package.json',
        changelog: 'CHANGELOG.md',
        tagPrefix: 'v',
        shippingPaths: ['runner.ts'],
        targets,
        members: [],
        zeroMajorBreaking: 'minor',
      },
    },
  });
}

async function createProjectFixture() {
  const root = await tempRoot('linux-only-native-packaging-');
  const projectRoot = path.join(root, 'project');
  await mkdir(projectRoot, { recursive: true });
  await writeFile(path.join(projectRoot, '.gitignore'), 'node_modules/\nartifact/\n');
  await writeFile(
    path.join(projectRoot, 'package.json'),
    `${JSON.stringify(
      {
        name: 'example-service',
        version: '1.0.0',
        private: true,
        release: { kind: 'patch', audience: [], migration: '' },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(projectRoot, 'bun.lock'), '{}\n');
  await writeFile(
    path.join(projectRoot, 'CHANGELOG.md'),
    '# Changelog\n\n## 1.0.0\n\nInitial Linux service release notes.\n',
  );
  const runnerEntrypoint = path.join(projectRoot, 'runner.ts');
  await writeFile(
    runnerEntrypoint,
    [
      "import { createManagedFileBoundary, writeFileAtomic } from 'stitchkit/files';",
      "import { observeProcessInstance } from 'stitchkit/process';",
      'const probe = await observeProcessInstance(process.pid);',
      'const boundary = await createManagedFileBoundary({ root: process.cwd() });',
      "await writeFileAtomic(process.cwd() + '/linux-probe', 'ok', { replace: true });",
      "const bytes = await boundary.read('linux-probe', { rejectSymlinks: true, singleLink: true, stable: true });",
      'console.log(probe.state, new TextDecoder().decode(bytes.bytes));',
      '',
    ].join('\n'),
  );
  const sha = await initGitRepo(projectRoot);
  await installLinuxOnlyStitchkit(projectRoot);
  return { root, projectRoot, runnerEntrypoint, sha };
}

describe('Linux-only target native packaging', () => {
  test('targetsRequireDarwinNative skips Darwin addons only for strictly Linux targets', () => {
    expect(targetsRequireDarwinNative(['linux-x64'])).toBe(false);
    expect(targetsRequireDarwinNative(['linux-x64', 'linux-arm64'])).toBe(false);
    expect(targetsRequireDarwinNative(['linux'])).toBe(false);
    expect(targetsRequireDarwinNative(['darwin-arm64'])).toBe(true);
    expect(targetsRequireDarwinNative(['linux-x64', 'darwin-arm64'])).toBe(true);
    expect(targetsRequireDarwinNative(['custom-target'])).toBe(true);
    expect(targetsRequireDarwinNative([])).toBe(true);
    expect(targetsRequireDarwinNative(undefined)).toBe(true);
  });

  test('Linux-only project packaging succeeds when Darwin .node addons are absent from StitchKit', async () => {
    const { root, projectRoot, runnerEntrypoint, sha } = await createProjectFixture();
    const artifactRoot = path.join(root, 'artifact');
    const config = defineReleaseDeployConfig({
      project: projectWithTargets(['linux-x64'], 'linux-x64'),
      projectRoot,
      artifactRoot,
      runnerEntrypoint,
    });

    await runPreDeployChecks(config, () => {});
    await buildReleaseArtifact(config, sha);

    const runnerRows = await verifyRuntimeProgram({
      root: artifactRoot,
      entry: 'release-runner.js',
    });
    const guardianRows = await verifyRuntimeProgram({
      root: artifactRoot,
      entry: 'release-launcher-guardian.js',
    });
    expect(runnerRows.filter((row) => row.file.endsWith('.node'))).toHaveLength(0);
    expect(guardianRows.filter((row) => row.file.endsWith('.node'))).toHaveLength(0);

    const expectedSha = await fileSha256(path.join(artifactRoot, 'release-runner.js'));
    expect(await hostedRunnerDigest(releaseRunnerProgram(config))).toBe(expectedSha);
    const committed = await assertReleaseConfigurationCommitted({ runner: config, sha });
    expect(committed.runnerSha256).toBe(expectedSha);

    const runDir = path.join(root, 'run');
    await mkdir(runDir, { recursive: true });
    const stdout = await requireProcess(
      ['bun', '--no-install', path.join(artifactRoot, 'release-runner.js')],
      runDir,
    );
    expect(stdout.trim()).toBe('observed ok');
  }, 90_000);

  async function expectNativeAssetMissing(work: Promise<unknown>): Promise<void> {
    const error = await work.catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) return;
    expect(error.message).toContain('runtime-program-native-packaging-unavailable');
    expect(String(error.cause)).toContain('NATIVE_ASSET_MISSING');
  }

  test('Darwin-targeted and unqualified projects fail closed with NATIVE_ASSET_MISSING', async () => {
    const { root, projectRoot, runnerEntrypoint, sha } = await createProjectFixture();

    const mixedConfig = defineReleaseDeployConfig({
      project: projectWithTargets(['linux-x64', 'darwin-arm64'], 'linux-x64'),
      projectRoot,
      artifactRoot: path.join(root, 'artifact-mixed'),
      runnerEntrypoint,
    });
    await expectNativeAssetMissing(runPreDeployChecks(mixedConfig, () => {}));
    await expectNativeAssetMissing(buildReleaseArtifact(mixedConfig, sha));
    await expectNativeAssetMissing(
      buildRuntimeProgram({
        entrypoint: runnerEntrypoint,
        root: path.join(root, 'artifact-darwin-only'),
        entry: 'release-runner.js',
        targets: ['darwin-arm64'],
      }),
    );
    await expectNativeAssetMissing(
      buildRuntimeProgram({
        entrypoint: runnerEntrypoint,
        root: path.join(root, 'artifact-unqualified'),
        entry: 'release-runner.js',
      }),
    );
  }, 90_000);
});

describe('devkit preview add native-assets.json diagnostics', () => {
  async function createPreviewFixture(options: {
    nativeAssets?: Record<string, unknown>;
    writeAddon?: boolean;
  }) {
    const root = await tempRoot('preview-native-assets-');
    const consumerRoot = path.join(root, 'consumer');
    const packageRoot = path.join(root, 'sample-kit');
    await mkdir(consumerRoot, { recursive: true });
    await mkdir(packageRoot, { recursive: true });
    await writeFile(
      path.join(consumerRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'sample-consumer',
          private: true,
          dependencies: { 'sample-kit': '1.0.0' },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(packageRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'sample-kit',
          version: '1.1.0',
          files: [
            'index.js',
            ...(options.nativeAssets !== undefined ? ['native-assets.json'] : []),
            ...(options.writeAddon ? ['native'] : []),
          ],
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(path.join(packageRoot, 'index.js'), 'export const ok = true;\n');
    if (options.nativeAssets !== undefined) {
      await writeFile(
        path.join(packageRoot, 'native-assets.json'),
        `${JSON.stringify(options.nativeAssets, null, 2)}\n`,
      );
    }
    if (options.writeAddon) {
      await mkdir(path.join(packageRoot, 'native'), { recursive: true });
      await writeFile(path.join(packageRoot, 'native/darwin-arm64.node'), 'fake-addon');
    }
    await initGitRepo(packageRoot);
    return { consumerRoot, packageRoot };
  }

  test('warns on empty assets in native-assets.json via API and CLI dry-run', async () => {
    const { consumerRoot, packageRoot } = await createPreviewFixture({
      nativeAssets: {
        formatVersion: 2,
        loader: 'darwin-native.cjs',
        assets: {},
      },
    });
    const dry = await previewPackage({
      consumerRoot,
      source: packageRoot,
      confirm: false,
      treeSource: SOURCE,
    });
    expect(dry.status).toBe('dry-run');
    expect(dry.warnings).toHaveLength(1);
    expect(dry.warnings[0]).toContain('preview-native-assets-empty');
    expect(dry.warnings[0]).toContain('NATIVE_ASSET_MISSING');

    const lines: string[] = [];
    const exitCode = await runPackagePreviewCli(['add', packageRoot, consumerRoot], {
      stdout: (line) => lines.push(line),
    });
    expect(exitCode).toBe(0);
    expect(lines[0]).toContain('⚠ preview-native-assets-empty');
    expect(lines[1]).toContain('→ would preview sample-kit 1.1.0');
  });

  test('warns when native-assets.json declares files missing from the packed tarball', async () => {
    const { consumerRoot, packageRoot } = await createPreviewFixture({
      nativeAssets: {
        formatVersion: 2,
        loader: 'darwin-native.cjs',
        assets: {
          arm64: {
            path: 'native/darwin-arm64.node',
            size: 10,
            sha256: 'a'.repeat(64),
          },
        },
      },
      writeAddon: false,
    });
    const dry = await previewPackage({
      consumerRoot,
      source: packageRoot,
      confirm: false,
      treeSource: SOURCE,
    });
    expect(dry.warnings).toHaveLength(1);
    expect(dry.warnings[0]).toContain('preview-native-assets-missing');
    expect(dry.warnings[0]).toContain('native/darwin-arm64.node');
  });

  test('emits no native-asset warning when all declared assets are packed or no manifest exists', async () => {
    const complete = await createPreviewFixture({
      nativeAssets: {
        formatVersion: 2,
        loader: 'darwin-native.cjs',
        assets: {
          arm64: {
            path: 'native/darwin-arm64.node',
            size: 10,
            sha256: 'a'.repeat(64),
          },
        },
      },
      writeAddon: true,
    });
    const completeDry = await previewPackage({
      consumerRoot: complete.consumerRoot,
      source: complete.packageRoot,
      confirm: false,
      treeSource: SOURCE,
    });
    expect(completeDry.warnings).toEqual([]);

    const plain = await createPreviewFixture({});
    const plainDry = await previewPackage({
      consumerRoot: plain.consumerRoot,
      source: plain.packageRoot,
      confirm: false,
      treeSource: SOURCE,
    });
    expect(plainDry.warnings).toEqual([]);
  });
});
