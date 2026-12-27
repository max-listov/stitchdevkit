import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync, runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { bunApi, defineApp } from '../release/src/app/define-app.ts';
import { expandApp } from '../release/src/app/expand-app.ts';
import { buildReleaseArtifact } from '../release/src/artifact/bundle.ts';
import { buildNpmUpdatePlan } from '../release/src/consumer-update/npm-update-plan.ts';
import { openConsumerUpdateRun } from '../release/src/consumer-update/run-state.ts';
import { defineReleaseDeployConfig } from '../release/src/contract/deploy-config.ts';
import {
  bindReleaseProject,
  reachableReleaseProject,
} from '../release/src/contract/project.ts';
import { prepareDeploymentCandidate } from '../release/src/deployment/candidate.ts';
import type { GithubReleasesNodeUpdateSource } from '../release/src/node/update/source-github-releases.ts';
import { deployProject } from '../release/src/runner/auto-deploy.ts';
import { runLocalReleaseCheck } from '../release/src/runner/local-check.ts';
import { runPreDeployChecks } from '../release/src/runner/pre-deploy-check.ts';
import { assertReleaseRunnerDevkit } from '../release/src/runner/release-runner-bin.ts';
import { tryDelegateDualInstalledDevkitRelease } from '../release/src/runner/release-runner-delegation.ts';
import { inspectConsumerGateProof, inspectSelf } from '../src/accountability/inspect.ts';
import { verifySelf } from '../src/accountability/verify.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import { verifyInstalledConsumerRelease } from '../src/consumer-verify.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { declarationMigrationDoctorCheck } from '../src/doctor-declaration-migration.ts';
import {
  classifyQualityPassportText,
  qualityGateCheck,
} from '../src/doctor-project-checks.ts';
import { verifyInstalledRelease } from '../src/installed-release.ts';
import { InstalledReleaseRefusal } from '../src/installed-release-refusal.ts';
import { verifySignedNpmConsumerRelease } from '../src/signed-npm-release.ts';
import { writeInstalledSdkBoundary } from './fixtures/installed-sdk-boundary.ts';

const tempRoot = temporaryRoots();
const SDK_DIR = path.resolve(import.meta.dir, '..');
const DOCTOR_CLI = path.join(SDK_DIR, 'src/doctor-cli.ts');
const VERIFY_CLI = path.join(SDK_DIR, 'src/consumer-verify-cli.ts');
const VALID_NPM_INTEGRITY =
  'sha512-IYmmqSV13A2xotmJHbOkwh8/sIzK/ZzVsDxoSJL7lSr8I4JMCMLopR4rCJJzVKo8IyK8OU1lXUiQjBT35DiijQ==';
const SAMPLE_TARBALL_BYTES = new Uint8Array(
  Buffer.from('synthetic-stitchdevkit-preview-tarball-payload-v1'),
);
const SAMPLE_HASH = sha256Hex(SAMPLE_TARBALL_BYTES);
const SAMPLE_SHORT = SAMPLE_HASH.slice(0, 12);
const SAMPLE_TARBALL_SRI = `sha512-${createHash('sha512').update(SAMPLE_TARBALL_BYTES).digest('base64')}`;

interface PreviewFixtureOptions {
  readonly devVersion?: string;
  readonly backedUpVersion?: string | null;
  readonly tarballHashPrefix?: string;
  readonly installedVersion?: string;
  readonly writeReceipt?: boolean;
  readonly writeTarball?: boolean;
  readonly rootSpecOverride?: string;
  readonly workspaceMode?: 'none' | 'aligned-tarball' | 'same-semver' | 'skewed-semver';
  readonly standaloneReleaseMode?: 'none' | 'shared-root-tarball' | 'nested-receipt';
}

async function createPreviewConsumer(
  options: PreviewFixtureOptions = {},
): Promise<{ root: string; buildHash: string; shortHash: string; devVersion: string }> {
  const devVersion = options.devVersion ?? '0.310.0';
  const backedUpVersion =
    options.backedUpVersion === undefined ? '0.293.1' : options.backedUpVersion;
  const shortHash = options.tarballHashPrefix ?? SAMPLE_SHORT;
  const installedVersion = options.installedVersion ?? devVersion;
  const workspaceMode = options.workspaceMode ?? 'none';
  const standaloneMode = options.standaloneReleaseMode ?? 'none';

  const root = await tempRoot('devkit-preview-verify-consumer-');
  const rootSpec =
    options.rootSpecOverride ??
    `file:./vendor/stitchdevkit/stitchdevkit-preview-${shortHash}.tgz`;

  const makeRootManifest = (devkitSpec: string) => ({
    name: 'sample-dev-consumer',
    private: true,
    type: 'module',
    ...(workspaceMode !== 'none' ? { workspaces: ['packages/*'] } : {}),
    scripts: {
      build: 'true',
      start: 'true',
      check: 'true',
      test: 'true',
      'devkit:verify': 'devkit verify --gate .',
    },
    dependencies: { zod: '^4.6.7' },
    devDependencies: { stitchdevkit: devkitSpec },
  });

  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify(makeRootManifest(rootSpec), null, 2)}\n`,
  );
  await writeFile(path.join(root, '.gitignore'), 'node_modules/\n.devkit/gates.json\n');
  await mkdir(path.join(root, '.devkit/previews'), { recursive: true });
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
        identity: {
          repositoryId: 'owner/sample-dev-consumer',
          project: 'sample-dev-consumer',
          productName: 'Sample Dev Consumer',
        },
        presentation: { version: 1, icon: 'heroicons:cube' },
      },
      null,
      2,
    )}\n`,
  );

  if (options.writeTarball !== false) {
    await mkdir(path.join(root, 'vendor/stitchdevkit'), { recursive: true });
    await writeFile(
      path.join(root, `vendor/stitchdevkit/stitchdevkit-preview-${shortHash}.tgz`),
      SAMPLE_TARBALL_BYTES,
    );
  }

  const lockWorkspaces: Record<string, Record<string, unknown>> = {
    '': {
      name: 'sample-dev-consumer',
      dependencies: { zod: '^4.6.7' },
      devDependencies: { stitchdevkit: rootSpec },
    },
  };
  const lockPackages: Record<string, unknown[]> = {
    stitchdevkit: [
      `stitchdevkit@${rootSpec.replace(/^file:/, '')}`,
      {
        dependencies: { 'sample-sdk-dep': '1.0.0' },
        peerDependencies: { zod: '^4.6.7' },
      },
      SAMPLE_TARBALL_SRI,
    ],
    'sample-sdk-dep': ['sample-sdk-dep@1.0.0', '', {}, VALID_NPM_INTEGRITY],
    zod: ['zod@4.6.7', '', {}, VALID_NPM_INTEGRITY],
  };

  if (workspaceMode !== 'none') {
    const backendDir = path.join(root, 'packages/backend');
    await mkdir(backendDir, { recursive: true });
    const backendSpec =
      workspaceMode === 'aligned-tarball'
        ? `file:../../vendor/stitchdevkit/stitchdevkit-preview-${shortHash}.tgz`
        : workspaceMode === 'same-semver'
          ? devVersion
          : '0.292.0';
    await writeFile(
      path.join(backendDir, 'package.json'),
      `${JSON.stringify(
        {
          name: '@sample/backend',
          private: true,
          dependencies: { zod: '^4.6.7', stitchdevkit: backendSpec },
        },
        null,
        2,
      )}\n`,
    );
    lockWorkspaces['packages/backend'] = {
      name: '@sample/backend',
      dependencies: { zod: '^4.6.7', stitchdevkit: backendSpec },
    };
  }

  await writeFile(
    path.join(root, 'bun.lock'),
    `${JSON.stringify(
      {
        lockfileVersion: 2,
        configVersion: 1,
        workspaces: lockWorkspaces,
        packages: lockPackages,
      },
      null,
      2,
    )}\n`,
  );

  if (options.writeReceipt !== false) {
    await writeFile(
      path.join(root, '.devkit/previews/stitchdevkit.json'),
      `${JSON.stringify(
        {
          schema: 'package-preview/v1',
          name: 'stitchdevkit',
          version: devVersion,
          archive: `vendor/stitchdevkit/stitchdevkit-preview-${SAMPLE_SHORT}.tgz`,
          sha256: SAMPLE_HASH,
          npmVersion: backedUpVersion,
          ...(backedUpVersion !== null
            ? { declaredSpecs: { 'package.json': backedUpVersion } }
            : {}),
          source: { commit: 'c'.repeat(40), dirty: true },
          installedAt: '2026-12-10T09:00:00.000Z',
        },
        null,
        2,
      )}\n`,
    );
  }

  await writeInstalledSdkBoundary(root, installedVersion);

  if (standaloneMode !== 'none') {
    const releaseDir = path.join(root, 'scripts/release');
    await mkdir(releaseDir, { recursive: true });
    const relSpec = `file:../../vendor/stitchdevkit/stitchdevkit-preview-${shortHash}.tgz`;
    await writeFile(
      path.join(releaseDir, 'package.json'),
      `${JSON.stringify(
        {
          name: 'sample-release-runner',
          private: true,
          type: 'module',
          dependencies: { zod: '^4.6.7', stitchdevkit: relSpec },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(releaseDir, 'bun.lock'),
      `${JSON.stringify(
        {
          lockfileVersion: 2,
          configVersion: 1,
          workspaces: {
            '': {
              name: 'sample-release-runner',
              dependencies: { zod: '^4.6.7', stitchdevkit: relSpec },
            },
          },
          packages: {
            stitchdevkit: [
              `stitchdevkit@${relSpec.replace(/^file:/, '')}`,
              {
                dependencies: { 'sample-sdk-dep': '1.0.0' },
                peerDependencies: { zod: '^4.6.7' },
              },
              SAMPLE_TARBALL_SRI,
            ],
            'sample-sdk-dep': ['sample-sdk-dep@1.0.0', '', {}, VALID_NPM_INTEGRITY],
            zod: ['zod@4.6.7', '', {}, VALID_NPM_INTEGRITY],
          },
        },
        null,
        2,
      )}\n`,
    );
    if (standaloneMode === 'nested-receipt') {
      await mkdir(path.join(releaseDir, '.devkit/previews'), { recursive: true });
      await writeFile(
        path.join(releaseDir, '.devkit/previews/stitchdevkit.json'),
        '{}\n',
      );
    }
    await writeFile(path.join(releaseDir, 'declaration.ts'), 'export const ok = true;\n');
    await writeInstalledSdkBoundary(releaseDir, installedVersion);
  }

  requireProcessSync(['git', 'init', '-q'], root);
  requireProcessSync(['git', 'config', 'user.email', 'test@example.com'], root);
  requireProcessSync(['git', 'config', 'user.name', 'Test User'], root);
  requireProcessSync(['git', 'add', '.'], root);
  requireProcessSync(['git', 'commit', '-q', '-m', 'init'], root);
  return { root, buildHash: SAMPLE_HASH, shortHash, devVersion };
}

const refusalCode = async (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => 'accepted',
    (error: unknown) =>
      error instanceof InstalledReleaseRefusal ? error.code : String(error),
  );

describe('unified DevKit preview verification, doctor warning, dual-install support, and legacy release refusals', () => {
  test('single-manifest npm consumer with verified DevKit preview passes verify, doctor (single warning), and gate', async () => {
    const { root, buildHash, shortHash, devVersion } = await createPreviewConsumer();

    const release = await verifyInstalledConsumerRelease(root);
    expect(release.source).toBe('npm');
    expect(release.version).toBe(devVersion);
    if (release.source === 'npm') {
      expect(release.devDelivery).toMatchObject({
        kind: 'preview',
        buildHash,
        backedUpVersion: '0.293.1',
        tarballRelativePath: `vendor/stitchdevkit/stitchdevkit-preview-${shortHash}.tgz`,
      });
    }

    const preDoctor = await doctorConsumer({ root });
    expect(preDoctor.state).not.toBe('not-adopted');
    expect(
      preDoctor.checks.find((check) => check.id === 'installed-release'),
    ).toMatchObject({ status: 'passed', blocking: true });
    const warning = preDoctor.checks.find(
      (check) => check.id === 'devkit-preview-active',
    );
    expect(warning).toMatchObject({ status: 'warning', blocking: false });
    expect(warning?.detail).toContain('devkit preview retire stitchdevkit --confirm');
    expect(preDoctor.checks.some((check) => check.id === 'package-preview-active')).toBe(
      false,
    );
    expect(preDoctor.checks.some((check) => check.id === 'dev-delivery-active')).toBe(
      false,
    );
    expect(
      preDoctor.checks.filter((check) => check.blocking && check.status === 'failed'),
    ).toEqual([]);

    const gateRun = await verifySelf({ root });
    expect(gateRun.gates).toBe('executed');
    expect((await verifySelf({ root })).gates).toBe('reused');

    const selfState = await inspectSelf({ root });
    expect(selfState.dependencies[0]).toMatchObject({
      name: 'stitchdevkit',
      version: devVersion,
      state: 'verified',
      details: [],
    });
    expect((await inspectConsumerGateProof({ root })).status).toBe('verified');

    const postDoctor = await doctorConsumer({ root });
    expect(postDoctor.state).toBe('verified');
    expect(postDoctor.ready).toBe(true);

    const cliDoctor = await runProcess([process.execPath, DOCTOR_CLI, root], root, {
      timeoutMs: 30_000,
    });
    expect(cliDoctor.exitCode, cliDoctor.stderr).toBe(0);
    expect(cliDoctor.stdout).toContain('⚠ using DevKit preview');

    const cliGate = await runProcess(
      [process.execPath, VERIFY_CLI, '--gate', root],
      root,
      { timeoutMs: 30_000, environmentWith: { DEVKIT_GATE_ADMITTED: '1' } },
    );
    expect(cliGate.exitCode, cliGate.stderr).toBe(0);
  });

  test('workspace consumers require every member to point at the preview archive (even matching semver is refused)', async () => {
    const aligned = await createPreviewConsumer({
      workspaceMode: 'aligned-tarball',
      devVersion: '0.310.0',
      backedUpVersion: '0.309.1',
    });
    const alignedRelease = await verifyInstalledConsumerRelease(aligned.root);
    expect(alignedRelease.source).toBe('npm');
    expect(alignedRelease.packageFiles).toEqual([
      'package.json',
      'packages/backend/package.json',
    ]);
    const alignedDoctor = await doctorConsumer({ root: aligned.root });
    expect(
      alignedDoctor.checks.filter((check) => check.blocking && check.status === 'failed'),
    ).toEqual([]);
    expect((await verifySelf({ root: aligned.root })).gates).toBe('executed');

    const sameSemver = await createPreviewConsumer({
      workspaceMode: 'same-semver',
      devVersion: '0.310.0',
      backedUpVersion: '0.310.0',
    });
    expect(await refusalCode(verifyInstalledRelease({ root: sameSemver.root }))).toBe(
      'npm-version-not-exact',
    );

    const skewed = await createPreviewConsumer({
      workspaceMode: 'skewed-semver',
      devVersion: '0.310.0',
      backedUpVersion: '0.310.0',
    });
    expect(await refusalCode(verifyInstalledRelease({ root: skewed.root }))).toBe(
      'npm-version-not-exact',
    );
  });

  test('dual-install consumers pass with a single root preview receipt and refuse nested receipts', async () => {
    const dualShared = await createPreviewConsumer({
      standaloneReleaseMode: 'shared-root-tarball',
    });
    const dualRelease = await verifyInstalledConsumerRelease(dualShared.root);
    expect(dualRelease.source).toBe('npm');
    expect(dualRelease.packageFiles).toEqual([
      'package.json',
      'scripts/release/package.json',
    ]);
    const realRootSdk = await realpath(
      path.join(dualShared.root, 'node_modules/stitchdevkit'),
    );
    const realReleaseSdk = await realpath(
      path.join(dualShared.root, 'scripts/release/node_modules/stitchdevkit'),
    );
    const declaration = path.join(dualShared.root, 'scripts/release/declaration.ts');
    const delegated = await tryDelegateDualInstalledDevkitRelease({
      cwd: dualShared.root,
      projectRoot: dualShared.root,
      declaration,
      args: ['epoch', 'due', '--json'],
      packageRoot: realRootSdk,
      version: dualShared.devVersion,
      execute: async () => 0,
    });
    expect(delegated).toEqual({ delegated: true, exitCode: 0 });
    await expect(
      assertReleaseRunnerDevkit({
        projectRoot: dualShared.root,
        declaration,
        packageRoot: realReleaseSdk,
        version: dualShared.devVersion,
      }),
    ).resolves.toBeUndefined();

    const sharedDoctor = await doctorConsumer({ root: dualShared.root });
    expect(
      sharedDoctor.checks.filter((check) => check.blocking && check.status === 'failed'),
    ).toEqual([]);

    const nested = await createPreviewConsumer({
      standaloneReleaseMode: 'nested-receipt',
    });
    expect(await refusalCode(verifyInstalledRelease({ root: nested.root }))).not.toBe(
      'accepted',
    );
  });

  test('fails closed on missing receipt, wrong hash, non-canonical path, tampered tarball, wrong installed version, corrupt receipt, and --signed-release; permits consumer-update with null backedUpVersion', async () => {
    const noReceipt = await createPreviewConsumer({ writeReceipt: false });
    const noReceiptDoctor = await doctorConsumer({ root: noReceipt.root });
    expect(noReceiptDoctor.state).toBe('adopted-unverified');
    expect(
      noReceiptDoctor.checks.some((check) => check.id === 'legacy-preview-form'),
    ).toBe(true);
    expect(noReceiptDoctor.nextCommand).toContain('devkit preview add');
    expect(await refusalCode(verifyInstalledRelease({ root: noReceipt.root }))).toBe(
      'receipt-layout',
    );

    const wrongHash = await createPreviewConsumer({ tarballHashPrefix: 'ffffffffffff' });
    expect(await refusalCode(verifyInstalledRelease({ root: wrongHash.root }))).not.toBe(
      'accepted',
    );

    const nonCanonical = await createPreviewConsumer({
      rootSpecOverride: `file:vendor/stitchdevkit/stitchdevkit-preview-${SAMPLE_SHORT}.tgz`,
    });
    expect(
      await refusalCode(verifyInstalledRelease({ root: nonCanonical.root })),
    ).not.toBe('accepted');

    const missingTarball = await createPreviewConsumer({ writeTarball: false });
    expect(
      await refusalCode(verifyInstalledRelease({ root: missingTarball.root })),
    ).not.toBe('accepted');

    const tamperedTarball = await createPreviewConsumer();
    await writeFile(
      path.join(
        tamperedTarball.root,
        `vendor/stitchdevkit/stitchdevkit-preview-${SAMPLE_SHORT}.tgz`,
      ),
      'tampered-bytes',
    );
    expect(
      await refusalCode(verifyInstalledRelease({ root: tamperedTarball.root })),
    ).toBe('npm-version-not-exact');

    const wrongInstalled = await createPreviewConsumer({
      devVersion: '0.310.0',
      installedVersion: '0.293.1',
    });
    expect(
      await refusalCode(verifyInstalledRelease({ root: wrongInstalled.root })),
    ).not.toBe('accepted');

    const corruptReceipt = await createPreviewConsumer();
    await writeFile(
      path.join(corruptReceipt.root, '.devkit/previews/stitchdevkit.json'),
      '{ not json',
    );
    expect(
      await refusalCode(verifyInstalledRelease({ root: corruptReceipt.root })),
    ).not.toBe('accepted');

    const activeForSigned = await createPreviewConsumer({ backedUpVersion: null });
    const keyPair = generateKeyPairSync('ed25519');
    const publicKeyPem = String(
      keyPair.publicKey.export({ type: 'spki', format: 'pem' }),
    );
    await expect(
      verifySignedNpmConsumerRelease({ root: activeForSigned.root, publicKeyPem }),
    ).rejects.toThrow('DevKit preview');

    const stubHead = async () => ({
      version: '0.309.0',
      tagName: 'v0.309.0',
      archiveName: 'stitchdevkit-0.309.0.tgz',
      archiveUrl: new URL('https://example.invalid/stitchdevkit-0.309.0.tgz'),
      archiveSha256: 'a'.repeat(64),
      archiveBytes: 128,
      metadataBytes: 64,
      repository: 'example/devkit',
    });
    const fakeGithubSource: GithubReleasesNodeUpdateSource = {
      kind: 'github-releases',
      repository: 'example/devkit',
    };
    const plan = await buildNpmUpdatePlan(
      openConsumerUpdateRun({
        request: { root: activeForSigned.root, check: false },
        readGithubHead: stubHead,
      }),
      fakeGithubSource,
    );
    expect(plan.mode).toBe('npm-update');
    expect(plan.installedVersion).toBeNull();
    expect(plan.retireReceiptPath).toBe(
      path.join(activeForSigned.root, '.devkit/previews/stitchdevkit.json'),
    );
  });

  test('release gates refuse retired .devkit/dev-tarballs/ markers and forbidden local dev-sdk paths with migration hints', async () => {
    const root = await tempRoot('devkit-legacy-release-refusal-');
    await mkdir(path.join(root, '.devkit/dev-tarballs'), { recursive: true });
    const legacyArchive = `.devkit/dev-tarballs/stitchdevkit-dev-${SAMPLE_SHORT}.tgz`;
    await writeFile(path.join(root, legacyArchive), SAMPLE_TARBALL_BYTES);
    await writeFile(path.join(root, '.devkit/dev-delivery-restore.json'), '{}\n');
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify(
        {
          name: 'sample-dev-consumer',
          private: true,
          type: 'module',
          scripts: { build: 'true', start: 'true', check: 'true', test: 'true' },
          dependencies: { zod: '^4.6.7' },
          devDependencies: { stitchdevkit: `file:${legacyArchive}` },
        },
        null,
        2,
      )}\n`,
    );
    const legacyDoctor = await doctorConsumer({ root });
    expect(legacyDoctor.state).toBe('adopted-unverified');
    expect(legacyDoctor.nextCommand).toContain(
      `devkit preview add ${legacyArchive} --confirm`,
    );

    const expanded = await expandApp(
      defineApp({ id: 'sample-dev-consumer', roles: { api: bunApi() } }),
      root,
    );
    const bound = bindReleaseProject(expanded.project, {
      repositoryRoot: root,
      runtimeRoot: path.join(root, '.runtime'),
      environmentFile: path.join(root, '.env'),
      productReleaseRegistryFile: path.join(root, '.products.json'),
    });
    const config = defineReleaseDeployConfig({
      project: reachableReleaseProject(bound, 'example-node'),
      componentGraph: expanded.componentGraph,
      projectRoot: root,
      runnerEntrypoint: path.join(root, 'devkit.config.ts'),
      artifactRoot: path.join(root, '.release-artifacts'),
    });

    await expect(
      runLocalReleaseCheck({ project: expanded.project, projectRoot: root }),
    ).rejects.toThrow('release-dev-delivery-refused');
    await expect(runPreDeployChecks(config)).rejects.toThrow(
      'release-dev-delivery-refused',
    );
    await expect(
      prepareDeploymentCandidate(config, {
        mode: 'direct',
        forceFull: false,
        dirty: false,
      }),
    ).rejects.toThrow('release-dev-delivery-refused');
    await expect(
      deployProject(config, {
        mode: 'direct',
        forceFull: false,
        dirty: false,
        repairHistory: false,
        json: false,
      }),
    ).rejects.toThrow('release-dev-delivery-refused');
    await expect(buildReleaseArtifact(config)).rejects.toThrow(
      'release-dev-delivery-refused',
    );

    await rm(path.join(root, '.devkit/dev-delivery-restore.json'));
    await expect(
      runLocalReleaseCheck({ project: expanded.project, projectRoot: root }),
    ).rejects.toThrow('release-dev-delivery-refused');
    await rm(path.join(root, '.devkit/dev-tarballs'), { recursive: true, force: true });
    await writeInstalledSdkBoundary(root, '0.293.1');
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify(
        {
          name: 'sample-dev-consumer',
          private: true,
          type: 'module',
          scripts: { build: 'true', start: 'true', check: 'true', test: 'true' },
          dependencies: {
            zod: '^4.6.7',
            'example-sdk':
              'file:/Users/fixture-user/.cache/example-sdk/dev-sdk/example-sdk-0.4.20-dev.s701c7ad702e8.tgz',
          },
          devDependencies: { stitchdevkit: '0.293.1' },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(root, 'bun.lock'),
      `${JSON.stringify(
        {
          lockfileVersion: 1,
          workspaces: {
            '': {
              name: 'sample-dev-consumer',
              dependencies: {
                zod: '^4.6.7',
                'example-sdk':
                  'file:/Users/fixture-user/.cache/example-sdk/dev-sdk/example-sdk-0.4.20-dev.s701c7ad702e8.tgz',
              },
              devDependencies: { stitchdevkit: '0.293.1' },
            },
          },
          packages: {
            stitchdevkit: [
              'stitchdevkit@0.293.1',
              '',
              {
                dependencies: { 'sample-sdk-dep': '1.0.0' },
                peerDependencies: { zod: '^4.6.7' },
              },
              VALID_NPM_INTEGRITY,
            ],
            'sample-sdk-dep': ['sample-sdk-dep@1.0.0', '', {}, VALID_NPM_INTEGRITY],
            zod: ['zod@4.6.7', '', {}, VALID_NPM_INTEGRITY],
          },
        },
        null,
        2,
      )}\n`,
    );
    expect((await verifyInstalledConsumerRelease(root)).source).toBe('npm');
    await expect(
      runLocalReleaseCheck({ project: expanded.project, projectRoot: root }),
    ).rejects.toThrow(
      /release-dev-delivery-refused:.*"example-sdk".*dependencies.*absolute file: path/u,
    );
    await expect(runPreDeployChecks(config)).rejects.toThrow(
      /release-dev-delivery-refused:.*"example-sdk"/u,
    );
    await expect(
      prepareDeploymentCandidate(config, {
        mode: 'direct',
        forceFull: false,
        dirty: false,
      }),
    ).rejects.toThrow(/release-dev-delivery-refused:.*"example-sdk"/u);
    await expect(
      deployProject(config, {
        mode: 'direct',
        forceFull: false,
        dirty: false,
        repairHistory: false,
        json: false,
      }),
    ).rejects.toThrow(/release-dev-delivery-refused:.*"example-sdk"/u);
    await expect(buildReleaseArtifact(config)).rejects.toThrow(
      /release-dev-delivery-refused:.*"example-sdk"/u,
    );
  });

  test('doctor quality-gate messages use devkit verify / devkit quality check and declaration migration recommends rm instead of git rm', async () => {
    const root = await tempRoot('devkit-doctor-wording-');
    const missingAttestation = await qualityGateCheck(
      path.join(root, '.devkit/gates.json'),
    );
    expect(missingAttestation.detail).toContain('`devkit verify`');
    expect(missingAttestation.detail).toContain('`devkit quality check`');
    expect(missingAttestation.detail).not.toContain('devkit-verify');
    expect(missingAttestation.detail).not.toContain('devkit-quality');

    const badPassport = classifyQualityPassportText(JSON.stringify({ schemaVersion: 1 }));
    expect(badPassport.check?.detail).toContain('`devkit quality check`');
    expect(badPassport.check?.detail).not.toContain('devkit-quality');

    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'sample-app', private: true }),
    );
    await writeFile(path.join(root, 'scripts/release/project-config.ts'), 'export {};\n');
    const migration = await declarationMigrationDoctorCheck(root);
    expect(migration?.detail).toContain('rm scripts/release/project-config.ts');
    expect(migration?.detail).not.toContain('git rm');
  });
});
