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
import { sha256Hex } from '../src/canonical-json.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { declarationMigrationDoctorCheck } from '../src/doctor-declaration-migration.ts';
import {
  classifyQualityPassportText,
  qualityGateCheck,
} from '../src/doctor-project-checks.ts';
import {
  InstalledReleaseRefusal,
  inspectConsumerGateProof,
  inspectSelf,
  verifyInstalledConsumerRelease,
  verifyInstalledRelease,
  verifySelf,
} from '../src/index.ts';
import { CURRENT_PACKAGE_SUPPLY } from '../src/package-supply-contract.ts';
import { verifySignedNpmConsumerRelease } from '../src/signed-npm-release.ts';

const tempRoot = temporaryRoots();
const SDK_DIR = path.resolve(import.meta.dir, '..');
const DOCTOR_CLI = path.join(SDK_DIR, 'src/doctor-cli.ts');
const VERIFY_CLI = path.join(SDK_DIR, 'src/consumer-verify-cli.ts');
const VALID_NPM_INTEGRITY =
  'sha512-IYmmqSV13A2xotmJHbOkwh8/sIzK/ZzVsDxoSJL7lSr8I4JMCMLopR4rCJJzVKo8IyK8OU1lXUiQjBT35DiijQ==';
const SAMPLE_DEV_HASH = sha256Hex('sample-consumer-dev-delivery-build-1');
const SAMPLE_DEV_SHORT = SAMPLE_DEV_HASH.slice(0, 12);
const SAMPLE_DEV_TARBALL_BYTES = new Uint8Array(
  Buffer.from('synthetic-stitchdevkit-dev-tarball-payload-v1'),
);
const SAMPLE_DEV_TARBALL_SRI = `sha512-${createHash('sha512').update(SAMPLE_DEV_TARBALL_BYTES).digest('base64')}`;

async function writeInstalledSdkBoundary(boundaryDir: string, version: string) {
  const devkitDir = path.join(boundaryDir, 'node_modules/stitchdevkit');
  await mkdir(path.join(devkitDir, 'lib'), { recursive: true });
  await mkdir(path.join(devkitDir, 'bin'), { recursive: true });
  await writeFile(
    path.join(devkitDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'stitchdevkit',
        version,
        type: 'module',
        exports: { '.': './index.js', './release': './release.js' },
        bin: { devkit: './bin/devkit.js' },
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
  await writeFile(path.join(devkitDir, 'release.js'), 'export const ok = true;\n');
  await writeFile(path.join(devkitDir, 'bin/devkit.js'), 'process.exit(0);\n');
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

interface DevDeliveryFixtureOptions {
  readonly devVersion?: string;
  readonly backedUpVersion?: string | null;
  readonly buildHash?: string;
  readonly tarballHashPrefix?: string;
  readonly installedVersion?: string;
  readonly writeBackup?: boolean;
  readonly writeTarball?: boolean;
  readonly rootSpecOverride?: string;
  readonly workspaceMode?: 'none' | 'aligned-tarball' | 'same-semver' | 'skewed-semver';
  readonly standaloneReleaseMode?:
    | 'none'
    | 'shared-root-tarball'
    | 'own-matching-backup'
    | 'own-mismatched-hash';
}

async function createDevDeliveryConsumer(
  options: DevDeliveryFixtureOptions = {},
): Promise<{ root: string; buildHash: string; shortHash: string; devVersion: string }> {
  const devVersion = options.devVersion ?? '0.310.0';
  const backedUpVersion =
    options.backedUpVersion === undefined ? '0.293.1' : options.backedUpVersion;
  const buildHash = options.buildHash ?? SAMPLE_DEV_HASH;
  const shortHash = options.tarballHashPrefix ?? buildHash.slice(0, 12);
  const installedVersion = options.installedVersion ?? devVersion;
  const workspaceMode = options.workspaceMode ?? 'none';
  const standaloneMode = options.standaloneReleaseMode ?? 'none';

  const root = await tempRoot('devkit-dev-delivery-consumer-');
  const rootSpec =
    options.rootSpecOverride ??
    `file:.devkit/dev-tarballs/stitchdevkit-dev-${shortHash}.tgz`;

  const makeRootManifest = (devkitSpec: string | null) => ({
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
    ...(devkitSpec !== null ? { devDependencies: { stitchdevkit: devkitSpec } } : {}),
  });

  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify(makeRootManifest(rootSpec), null, 2)}\n`,
  );
  await writeFile(
    path.join(root, '.gitignore'),
    'node_modules/\n.devkit/gates.json\n.devkit/dev-tarballs/\n.devkit/dev-delivery-restore.json\n',
  );
  await mkdir(path.join(root, '.devkit'), { recursive: true });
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
    await mkdir(path.join(root, '.devkit/dev-tarballs'), { recursive: true });
    await writeFile(
      path.join(root, `.devkit/dev-tarballs/stitchdevkit-dev-${shortHash}.tgz`),
      SAMPLE_DEV_TARBALL_BYTES,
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
      SAMPLE_DEV_TARBALL_SRI,
    ],
    'sample-sdk-dep': ['sample-sdk-dep@1.0.0', '', {}, VALID_NPM_INTEGRITY],
    zod: ['zod@4.6.7', '', {}, VALID_NPM_INTEGRITY],
  };

  if (workspaceMode !== 'none') {
    const backendDir = path.join(root, 'packages/backend');
    await mkdir(backendDir, { recursive: true });
    const backendSpec =
      workspaceMode === 'aligned-tarball'
        ? `file:../../.devkit/dev-tarballs/stitchdevkit-dev-${shortHash}.tgz`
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
    lockPackages['@sample/backend/stitchdevkit'] =
      workspaceMode === 'aligned-tarball'
        ? [
            `stitchdevkit@../../.devkit/dev-tarballs/stitchdevkit-dev-${shortHash}.tgz`,
            {
              dependencies: { 'sample-sdk-dep': '1.0.0' },
              peerDependencies: { zod: '^4.6.7' },
            },
            SAMPLE_DEV_TARBALL_SRI,
          ]
        : [
            `stitchdevkit@${backendSpec}`,
            '',
            {
              dependencies: { 'sample-sdk-dep': '1.0.0' },
              peerDependencies: { zod: '^4.6.7' },
            },
            VALID_NPM_INTEGRITY,
          ];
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

  if (options.writeBackup !== false) {
    await writeFile(
      path.join(root, '.devkit/dev-delivery-restore.json'),
      `${JSON.stringify(
        {
          schema: 'consumer-dev-delivery-backup/v1',
          buildHash,
          version: devVersion,
          tarballPath: `/tmp/stitchdevkit-${devVersion}.tgz`,
          packageJson: `${JSON.stringify(makeRootManifest(backedUpVersion), null, 2)}\n`,
          bunLock: '{}\n',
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
    const otherHash = sha256Hex('mismatched-release-boundary-hash');
    const relHash = standaloneMode === 'own-mismatched-hash' ? otherHash : buildHash;
    const relShort = relHash.slice(0, 12);
    const relSpec =
      standaloneMode === 'shared-root-tarball'
        ? `file:../../.devkit/dev-tarballs/stitchdevkit-dev-${shortHash}.tgz`
        : `file:.devkit/dev-tarballs/stitchdevkit-dev-${relShort}.tgz`;
    const makeRelManifest = (spec: string) => ({
      name: 'sample-release-runner',
      private: true,
      type: 'module',
      dependencies: { zod: '^4.6.7', stitchdevkit: spec },
    });
    await writeFile(
      path.join(releaseDir, 'package.json'),
      `${JSON.stringify(makeRelManifest(relSpec), null, 2)}\n`,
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
              SAMPLE_DEV_TARBALL_SRI,
            ],
            'sample-sdk-dep': ['sample-sdk-dep@1.0.0', '', {}, VALID_NPM_INTEGRITY],
            zod: ['zod@4.6.7', '', {}, VALID_NPM_INTEGRITY],
          },
        },
        null,
        2,
      )}\n`,
    );
    if (standaloneMode !== 'shared-root-tarball') {
      await mkdir(path.join(releaseDir, '.devkit/dev-tarballs'), { recursive: true });
      await writeFile(
        path.join(releaseDir, `.devkit/dev-tarballs/stitchdevkit-dev-${relShort}.tgz`),
        SAMPLE_DEV_TARBALL_BYTES,
      );
      await writeFile(
        path.join(releaseDir, '.devkit/dev-delivery-restore.json'),
        `${JSON.stringify(
          {
            schema: 'consumer-dev-delivery-backup/v1',
            buildHash: relHash,
            version: devVersion,
            tarballPath: `/tmp/stitchdevkit-${devVersion}.tgz`,
            packageJson: `${JSON.stringify(makeRelManifest(backedUpVersion ?? devVersion), null, 2)}\n`,
            bunLock: '{}\n',
            installedAt: '2026-12-10T09:00:00.000Z',
          },
          null,
          2,
        )}\n`,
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
  return { root, buildHash, shortHash, devVersion };
}

const refusalCode = async (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => 'accepted',
    (error: unknown) =>
      error instanceof InstalledReleaseRefusal ? error.code : String(error),
  );

describe('active consumer dev-delivery verification, doctor warning, workspace/dual-install support, and fail-closed safety', () => {
  test('single-manifest npm consumer with verified active dev-delivery passes verifyInstalledConsumerRelease, doctor (with warning), and devkit verify --gate', async () => {
    const { root, buildHash, shortHash, devVersion } = await createDevDeliveryConsumer();

    const release = await verifyInstalledConsumerRelease(root);
    expect(release.source).toBe('npm');
    expect(release.version).toBe(devVersion);
    if (release.source === 'npm') {
      expect(release.devDelivery).toMatchObject({
        buildHash,
        backedUpVersion: '0.293.1',
        tarballRelativePath: `.devkit/dev-tarballs/stitchdevkit-dev-${shortHash}.tgz`,
      });
    }

    const preDoctor = await doctorConsumer({ root });
    expect(preDoctor.state).not.toBe('not-adopted');
    expect(
      preDoctor.checks.find((check) => check.id === 'installed-release'),
    ).toMatchObject({ status: 'passed', blocking: true });
    const devWarning = preDoctor.checks.find(
      (check) => check.id === 'dev-delivery-active',
    );
    expect(devWarning).toMatchObject({
      status: 'warning',
      blocking: false,
    });
    expect(devWarning?.detail).toContain('temporary dev-delivery build active');
    expect(devWarning?.detail).toContain('run dev:restore before release');
    expect(
      preDoctor.checks.find((check) => check.id === 'sdk-dependencies'),
    ).toMatchObject({ status: 'passed' });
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
    expect(
      postDoctor.checks.find((check) => check.id === 'dev-delivery-active'),
    ).toMatchObject({ status: 'warning', blocking: false });

    const cliDoctor = await runProcess([process.execPath, DOCTOR_CLI, root], root, {
      timeoutMs: 30_000,
    });
    expect(cliDoctor.exitCode, cliDoctor.stderr).toBe(0);
    expect(cliDoctor.stdout).toContain('⚠ temporary dev-delivery build active');

    const cliGate = await runProcess(
      [process.execPath, VERIFY_CLI, '--gate', root],
      root,
      { timeoutMs: 30_000, environmentWith: { DEVKIT_GATE_ADMITTED: '1' } },
    );
    expect(cliGate.exitCode, cliGate.stderr).toBe(0);
  });

  test('workspace consumers pass when child workspace aligns to dev tarball or keeps exact matching semver, and fail closed on version skew', async () => {
    const aligned = await createDevDeliveryConsumer({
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

    const sameSemver = await createDevDeliveryConsumer({
      workspaceMode: 'same-semver',
      devVersion: '0.310.0',
      backedUpVersion: '0.310.0',
    });
    const sameSemverRelease = await verifyInstalledConsumerRelease(sameSemver.root);
    expect(sameSemverRelease.source).toBe('npm');
    const sameSemverDoctor = await doctorConsumer({ root: sameSemver.root });
    expect(
      sameSemverDoctor.checks.filter(
        (check) => check.blocking && check.status === 'failed',
      ),
    ).toEqual([]);
    expect((await verifySelf({ root: sameSemver.root })).gates).toBe('executed');

    const skewed = await createDevDeliveryConsumer({
      workspaceMode: 'skewed-semver',
      devVersion: '0.310.0',
      backedUpVersion: '0.310.0',
    });
    expect(await refusalCode(verifyInstalledRelease({ root: skewed.root }))).toBe(
      'npm-version-mismatch',
    );
  });

  test('dual-install consumers (root + scripts/release) pass verifyInstalledConsumerRelease and runner delegation on matching buildHash, and fail closed on hash mismatch', async () => {
    const dualOwn = await createDevDeliveryConsumer({
      standaloneReleaseMode: 'own-matching-backup',
    });
    const dualRelease = await verifyInstalledConsumerRelease(dualOwn.root);
    expect(dualRelease.source).toBe('npm');
    expect(dualRelease.packageFiles).toEqual([
      'package.json',
      'scripts/release/package.json',
    ]);
    const realRootSdk = await realpath(
      path.join(dualOwn.root, 'node_modules/stitchdevkit'),
    );
    const realReleaseSdk = await realpath(
      path.join(dualOwn.root, 'scripts/release/node_modules/stitchdevkit'),
    );
    if (dualRelease.source === 'npm') {
      expect(dualRelease.installedPaths).toContain(realRootSdk);
      expect(dualRelease.installedPaths).toContain(realReleaseSdk);
    }

    const declaration = path.join(dualOwn.root, 'scripts/release/declaration.ts');
    const delegated = await tryDelegateDualInstalledDevkitRelease({
      cwd: dualOwn.root,
      projectRoot: dualOwn.root,
      declaration,
      args: ['epoch', 'due', '--json'],
      packageRoot: realRootSdk,
      version: dualOwn.devVersion,
      execute: async () => 0,
    });
    expect(delegated).toEqual({ delegated: true, exitCode: 0 });
    await expect(
      assertReleaseRunnerDevkit({
        projectRoot: dualOwn.root,
        declaration,
        packageRoot: realReleaseSdk,
        version: dualOwn.devVersion,
      }),
    ).resolves.toBeUndefined();

    const dualShared = await createDevDeliveryConsumer({
      standaloneReleaseMode: 'shared-root-tarball',
    });
    expect((await verifyInstalledConsumerRelease(dualShared.root)).source).toBe('npm');
    const sharedDoctor = await doctorConsumer({ root: dualShared.root });
    expect(
      sharedDoctor.checks.filter((check) => check.blocking && check.status === 'failed'),
    ).toEqual([]);

    const dualMismatch = await createDevDeliveryConsumer({
      standaloneReleaseMode: 'own-mismatched-hash',
    });
    expect(
      await refusalCode(verifyInstalledRelease({ root: dualMismatch.root })),
    ).not.toBe('accepted');
  });

  test('fails closed on ordinary file: tarballs without backup, tampered backups, missing/tampered tarballs, mismatched node_modules, and --signed-release', async () => {
    const noBackup = await createDevDeliveryConsumer({ writeBackup: false });
    expect((await doctorConsumer({ root: noBackup.root })).state).toBe('not-adopted');
    expect(await refusalCode(verifyInstalledRelease({ root: noBackup.root }))).toBe(
      'receipt-layout',
    );

    const wrongHash = await createDevDeliveryConsumer({
      tarballHashPrefix: 'ffffffffffff',
    });
    expect(await refusalCode(verifyInstalledRelease({ root: wrongHash.root }))).not.toBe(
      'accepted',
    );

    const missingBackupSemver = await createDevDeliveryConsumer({
      backedUpVersion: null,
    });
    expect(
      await refusalCode(verifyInstalledRelease({ root: missingBackupSemver.root })),
    ).not.toBe('accepted');

    const rangeBackupSemver = await createDevDeliveryConsumer({
      backedUpVersion: '^0.293.1',
    });
    expect(
      await refusalCode(verifyInstalledRelease({ root: rangeBackupSemver.root })),
    ).not.toBe('accepted');

    const wrongPath = await createDevDeliveryConsumer({
      rootSpecOverride: `file:.devkit/archives/stitchdevkit-dev-${SAMPLE_DEV_SHORT}.tgz`,
    });
    expect(await refusalCode(verifyInstalledRelease({ root: wrongPath.root }))).not.toBe(
      'accepted',
    );

    const missingTarball = await createDevDeliveryConsumer({ writeTarball: false });
    expect(
      await refusalCode(verifyInstalledRelease({ root: missingTarball.root })),
    ).not.toBe('accepted');

    const tamperedTarball = await createDevDeliveryConsumer();
    await writeFile(
      path.join(
        tamperedTarball.root,
        `.devkit/dev-tarballs/stitchdevkit-dev-${SAMPLE_DEV_SHORT}.tgz`,
      ),
      'tampered-bytes',
    );
    expect(
      await refusalCode(verifyInstalledRelease({ root: tamperedTarball.root })),
    ).toBe('npm-lockfile-mismatch');

    const wrongInstalled = await createDevDeliveryConsumer({
      devVersion: '0.310.0',
      installedVersion: '0.293.1',
    });
    expect(
      await refusalCode(verifyInstalledRelease({ root: wrongInstalled.root })),
    ).not.toBe('accepted');

    const corruptBackup = await createDevDeliveryConsumer();
    await writeFile(
      path.join(corruptBackup.root, '.devkit/dev-delivery-restore.json'),
      '{ not json',
    );
    expect(
      await refusalCode(verifyInstalledRelease({ root: corruptBackup.root })),
    ).not.toBe('accepted');

    const activeForSigned = await createDevDeliveryConsumer();
    const keyPair = generateKeyPairSync('ed25519');
    const publicKeyPem = String(
      keyPair.publicKey.export({ type: 'spki', format: 'pem' }),
    );
    await expect(
      verifySignedNpmConsumerRelease({
        root: activeForSigned.root,
        publicKeyPem,
      }),
    ).rejects.toThrow('dev-delivery');

    /* consumer-update --check previews from backed-up npm semver while apply refuses active dev-delivery. */
    const stubHead = async () => ({
      version: '0.310.0',
      tagName: 'v0.310.0',
      archiveName: 'stitchdevkit-0.310.0.tgz',
      archiveUrl: new URL('https://example.invalid/stitchdevkit-0.310.0.tgz'),
      archiveSha256: 'a'.repeat(64),
      archiveBytes: 128,
      metadataBytes: 64,
      repository: 'example/devkit',
    });
    const fakeGithubSource: GithubReleasesNodeUpdateSource = {
      kind: 'github-releases',
      repository: 'example/devkit',
    };
    const previewPlan = await buildNpmUpdatePlan(
      openConsumerUpdateRun({
        request: { root: activeForSigned.root, check: true },
        readGithubHead: stubHead,
      }),
      fakeGithubSource,
    );
    expect(previewPlan.mode).toBe('npm-update');
    expect(previewPlan.installedVersion).toBe('0.293.1');
    await expect(
      buildNpmUpdatePlan(
        openConsumerUpdateRun({
          request: { root: activeForSigned.root, check: false },
          readGithubHead: stubHead,
        }),
        fakeGithubSource,
      ),
    ).rejects.toThrow('consumer-update-dev-delivery-active');
  });

  test('release check, pre-deploy checks, candidate prepare, deployProject, and bundle all refuse active dev-delivery fail-closed', async () => {
    const { root } = await createDevDeliveryConsumer();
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
    const reachable = reachableReleaseProject(bound, 'example-node');
    const config = defineReleaseDeployConfig({
      project: reachable,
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

    /* Negative control: removing backup while leaving dev-tarball spec in package.json still refuses release check. */
    await rm(path.join(root, '.devkit/dev-delivery-restore.json'));
    await expect(
      runLocalReleaseCheck({ project: expanded.project, projectRoot: root }),
    ).rejects.toThrow('release-dev-delivery-refused');

    /* Third-party local dev-sdk tarball in package.json blocks all release gates while non-release verify still allows it. */
    await rm(path.join(root, '.devkit/dev-tarballs'), { recursive: true, force: true });
    await writeInstalledSdkBoundary(root, '0.293.1');
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify(
        {
          name: 'sample-dev-consumer',
          private: true,
          type: 'module',
          scripts: {
            build: 'true',
            start: 'true',
            check: 'true',
            test: 'true',
            'devkit:verify': 'devkit verify --gate .',
          },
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
