import { describe, expect, test } from 'bun:test';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync, runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { inspectConsumerGateProof, inspectSelf } from '../src/accountability/inspect.ts';
import { verifySelf } from '../src/accountability/verify.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { verifyInstalledRelease } from '../src/installed-release.ts';
import { InstalledReleaseRefusal } from '../src/installed-release-refusal.ts';
import { CURRENT_PACKAGE_SUPPLY } from '../src/package-supply-contract.ts';

const tempRoot = temporaryRoots();
const SDK_DIR = path.resolve(import.meta.dir, '..');
const DOCTOR_CLI = path.join(SDK_DIR, 'src/doctor-cli.ts');
const VERIFY_CLI = path.join(SDK_DIR, 'src/consumer-verify-cli.ts');
const VALID_INTEGRITY =
  'sha512-IYmmqSV13A2xotmJHbOkwh8/sIzK/ZzVsDxoSJL7lSr8I4JMCMLopR4rCJJzVKo8IyK8OU1lXUiQjBT35DiijQ==';
const ALT_INTEGRITY =
  'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';

interface NpmFixtureOptions {
  version?: string;
  spec?: string;
  section?:
    | 'dependencies'
    | 'devDependencies'
    | 'optionalDependencies'
    | 'peerDependencies';
  lockSection?:
    | 'dependencies'
    | 'devDependencies'
    | 'optionalDependencies'
    | 'peerDependencies';
  installedVersion?: string;
  lockfileVersion?: number;
  lockVersion?: string;
  lockResolvedVersion?: string;
  lockIntegrity?: string | null;
  hoistDevkitInLock?: boolean;
  includeGate?: boolean;
  includeBunLock?: boolean;
  includeNodeModules?: boolean;
  rootOverrides?: Record<string, string>;
  workspaces?: Record<string, { spec?: string; installedVersion?: string }>;
  standaloneBoundaries?: Record<
    string,
    {
      spec?: string;
      includeBunLock?: boolean;
      lockIntegrity?: string;
      installedVersion?: string;
    }
  >;
  duplicateSection?: boolean;
  peerDependencies?: Record<string, string>;
  extraLockWorkspaces?: Record<string, Record<string, unknown>>;
  extraLockPackages?: Record<string, unknown[]>;
}

async function writeInstalledPackage(
  targetDir: string,
  metadata: Record<string, unknown>,
  entrySource = 'export const ok = true;\n',
): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  await writeFile(
    path.join(targetDir, 'package.json'),
    `${JSON.stringify(metadata, null, 2)}\n`,
  );
  await writeFile(path.join(targetDir, 'index.js'), entrySource);
}

async function createNpmConsumer(options: NpmFixtureOptions = {}): Promise<string> {
  const version = options.version ?? '0.293.1';
  const spec = options.spec ?? version;
  const section = options.section ?? 'devDependencies';
  const lockSection = options.lockSection ?? section;
  const installedVersion = options.installedVersion ?? version;
  const lockVersion = options.lockVersion ?? version;
  const lockResolvedVersion = options.lockResolvedVersion ?? lockVersion;
  const includeGate = options.includeGate ?? true;
  const includeBunLock = options.includeBunLock ?? true;
  const includeNodeModules = options.includeNodeModules ?? true;

  const root = await tempRoot('devkit-npm-consumer-');
  const workspaceNames = Object.keys(options.workspaces ?? {});
  const rootSections: Record<string, Record<string, string>> = {
    dependencies: {
      zod: '^4.6.7',
      ...(options.duplicateSection ? { stitchdevkit: spec } : {}),
    },
    ...(options.peerDependencies ? { peerDependencies: options.peerDependencies } : {}),
  };
  rootSections[section] = { ...(rootSections[section] ?? {}), stitchdevkit: spec };
  const rootPackage: Record<string, unknown> = {
    name: 'sample-npm-consumer',
    private: true,
    type: 'module',
    ...(workspaceNames.length > 0 ? { workspaces: ['packages/*'] } : {}),
    ...(options.rootOverrides ? { overrides: options.rootOverrides } : {}),
    scripts: {
      check: 'true',
      'devkit:verify': 'devkit-verify --gate .',
    },
    ...rootSections,
  };
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify(rootPackage, null, 2)}\n`,
  );
  await writeFile(path.join(root, '.gitignore'), 'node_modules/\n.devkit/gates.json\n');

  if (includeGate) {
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
  }

  const rootLockSections: Record<string, Record<string, string>> = {
    dependencies: { zod: '^4.6.7' },
    ...(options.peerDependencies ? { peerDependencies: options.peerDependencies } : {}),
  };
  rootLockSections[lockSection] = {
    ...(rootLockSections[lockSection] ?? {}),
    stitchdevkit: lockVersion,
  };
  const lockWorkspaces: Record<string, Record<string, unknown>> = {
    '': {
      name: 'sample-npm-consumer',
      ...rootLockSections,
    },
    ...(options.extraLockWorkspaces ?? {}),
  };

  for (const [workspaceRel, config] of Object.entries(options.workspaces ?? {})) {
    const wsDir = path.join(root, workspaceRel);
    await mkdir(wsDir, { recursive: true });
    const wsSpec = config.spec ?? version;
    await writeFile(
      path.join(wsDir, 'package.json'),
      `${JSON.stringify(
        {
          name: `@sample/${path.basename(workspaceRel)}`,
          private: true,
          dependencies: { zod: '^4.6.7' },
          devDependencies: { stitchdevkit: wsSpec },
        },
        null,
        2,
      )}\n`,
    );
    lockWorkspaces[workspaceRel] = {
      name: `@sample/${path.basename(workspaceRel)}`,
      dependencies: { zod: '^4.6.7' },
      devDependencies: { stitchdevkit: lockVersion },
    };
    if (config.installedVersion !== undefined) {
      await writeInstalledPackage(path.join(wsDir, 'node_modules/stitchdevkit'), {
        name: 'stitchdevkit',
        version: config.installedVersion,
        type: 'module',
        exports: { '.': './index.js' },
        devkitSupply: CURRENT_PACKAGE_SUPPLY,
        dependencies: { 'sample-sdk-dep': '1.0.0' },
        peerDependencies: { zod: '^4.6.7' },
        entrypoints: { update: './lib/entrypoints/update.js' },
      });
    }
  }

  if (includeBunLock) {
    const devkitTuple: unknown[] =
      options.lockIntegrity === null
        ? [`stitchdevkit@${lockResolvedVersion}`, '', {}]
        : [
            `stitchdevkit@${lockResolvedVersion}`,
            '',
            {
              dependencies: { 'sample-sdk-dep': '1.0.0' },
              peerDependencies: { zod: '^4.6.7' },
            },
            options.lockIntegrity ?? VALID_INTEGRITY,
          ];
    const lockObject = {
      lockfileVersion: options.lockfileVersion ?? 2,
      configVersion: 1,
      workspaces: lockWorkspaces,
      packages: {
        ...(options.hoistDevkitInLock === false ? {} : { stitchdevkit: devkitTuple }),
        'sample-sdk-dep': ['sample-sdk-dep@1.0.0', '', {}, VALID_INTEGRITY],
        zod: ['zod@4.6.7', '', {}, VALID_INTEGRITY],
        ...(options.extraLockPackages ?? {}),
      },
    };
    // Emit JSONC with trailing comma just like real Bun lockfiles.
    const jsonc = `${JSON.stringify(lockObject, null, 2).replace(/\n\}$/, ',\n}')}\n`;
    await writeFile(path.join(root, 'bun.lock'), jsonc);
  }

  for (const [boundaryRel, config] of Object.entries(
    options.standaloneBoundaries ?? {},
  )) {
    const boundaryDir = path.join(root, boundaryRel);
    await mkdir(boundaryDir, { recursive: true });
    const boundarySpec = config.spec ?? version;
    await writeFile(
      path.join(boundaryDir, 'package.json'),
      `${JSON.stringify(
        {
          name: `standalone-${path.basename(boundaryRel)}`,
          private: true,
          type: 'module',
          dependencies: { zod: '^4.6.7', stitchdevkit: boundarySpec },
        },
        null,
        2,
      )}\n`,
    );
    if (config.includeBunLock ?? true) {
      const boundaryLock = {
        lockfileVersion: options.lockfileVersion ?? 2,
        configVersion: 1,
        workspaces: {
          '': {
            name: `standalone-${path.basename(boundaryRel)}`,
            dependencies: { zod: '^4.6.7', stitchdevkit: boundarySpec },
          },
        },
        packages: {
          stitchdevkit: [
            `stitchdevkit@${boundarySpec}`,
            '',
            {
              dependencies: { 'sample-sdk-dep': '1.0.0' },
              peerDependencies: { zod: '^4.6.7' },
            },
            config.lockIntegrity ?? VALID_INTEGRITY,
          ],
          'sample-sdk-dep': ['sample-sdk-dep@1.0.0', '', {}, VALID_INTEGRITY],
          zod: ['zod@4.6.7', '', {}, VALID_INTEGRITY],
        },
      };
      await writeFile(
        path.join(boundaryDir, 'bun.lock'),
        `${JSON.stringify(boundaryLock, null, 2)}\n`,
      );
    }
    const boundaryInstalled = config.installedVersion ?? boundarySpec;
    await writeInstalledPackage(path.join(boundaryDir, 'node_modules/stitchdevkit'), {
      name: 'stitchdevkit',
      version: boundaryInstalled,
      type: 'module',
      exports: { '.': './index.js' },
      devkitSupply: CURRENT_PACKAGE_SUPPLY,
      dependencies: { 'sample-sdk-dep': '1.0.0' },
      peerDependencies: { zod: '^4.6.7' },
      entrypoints: { update: './lib/entrypoints/update.js' },
    });
    await mkdir(path.join(boundaryDir, 'node_modules/stitchdevkit/lib'), {
      recursive: true,
    });
    await writeFile(
      path.join(boundaryDir, 'node_modules/stitchdevkit/lib/package-imports.json'),
      `${JSON.stringify(
        {
          schema: 'devkit-package-imports/v1',
          imports: { 'sample-sdk-dep': ['sample-sdk-dep'], zod: ['zod'] },
        },
        null,
        2,
      )}\n`,
    );
    await writeInstalledPackage(path.join(boundaryDir, 'node_modules/sample-sdk-dep'), {
      name: 'sample-sdk-dep',
      version: '1.0.0',
      type: 'module',
      exports: { '.': './index.js' },
    });
    await writeInstalledPackage(path.join(boundaryDir, 'node_modules/zod'), {
      name: 'zod',
      version: '4.6.7',
      type: 'module',
      exports: { '.': './index.js' },
    });
  }

  if (includeNodeModules) {
    const devkitDir = path.join(root, 'node_modules/stitchdevkit');
    await writeInstalledPackage(devkitDir, {
      name: 'stitchdevkit',
      version: installedVersion,
      type: 'module',
      exports: { '.': './index.js' },
      devkitSupply: CURRENT_PACKAGE_SUPPLY,
      dependencies: { 'sample-sdk-dep': '1.0.0' },
      peerDependencies: { zod: '^4.6.7' },
      entrypoints: { update: './lib/entrypoints/update.js' },
    });
    await mkdir(path.join(devkitDir, 'lib'), { recursive: true });
    await writeFile(
      path.join(devkitDir, 'lib/package-imports.json'),
      `${JSON.stringify(
        {
          schema: 'devkit-package-imports/v1',
          imports: {
            'sample-sdk-dep': ['sample-sdk-dep'],
            zod: ['zod'],
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeInstalledPackage(path.join(root, 'node_modules/sample-sdk-dep'), {
      name: 'sample-sdk-dep',
      version: '1.0.0',
      type: 'module',
      exports: { '.': './index.js' },
    });
    await writeInstalledPackage(path.join(root, 'node_modules/zod'), {
      name: 'zod',
      version: '4.6.7',
      type: 'module',
      exports: { '.': './index.js' },
    });
  }

  requireProcessSync(['git', 'init', '-q'], root);
  requireProcessSync(['git', 'config', 'user.email', 'test@example.com'], root);
  requireProcessSync(['git', 'config', 'user.name', 'Test User'], root);
  requireProcessSync(['git', 'add', '.'], root);
  requireProcessSync(['git', 'commit', '-q', '-m', 'init'], root);
  return root;
}

const refusalCode = async (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => 'accepted',
    (error: unknown) =>
      error instanceof InstalledReleaseRefusal ? error.code : String(error),
  );

describe('npm-installed stitchdevkit verification and doctor', () => {
  test('accepts a clean npm consumer without .devkit/dependencies.json, tgz or origin-profile', async () => {
    const root = await createNpmConsumer({
      extraLockPackages: {
        '@other/stitchdevkit': ['@other/stitchdevkit@9.9.9', '', {}, VALID_INTEGRITY],
      },
    });
    const release = await verifyInstalledRelease({
      root,
      profileInput: { targetRoot: root },
    });
    expect(release.source).toBe('npm');
    expect(release.version).toBe('0.293.1');
    if (release.source === 'npm') {
      expect(release.integrity).toBe(VALID_INTEGRITY);
      expect(release.packageFiles).toEqual(['package.json']);
    }

    const preDoctor = await doctorConsumer({ root });
    expect(
      preDoctor.checks.find((check) => check.id === 'installed-release'),
    ).toMatchObject({ status: 'passed', blocking: true });
    expect(
      preDoctor.checks.find((check) => check.id === 'sdk-dependencies'),
    ).toMatchObject({ status: 'passed' });
    expect(preDoctor.checks.find((check) => check.id === 'lockfiles')).toMatchObject({
      status: 'passed',
    });
    expect(
      preDoctor.checks.filter((check) => check.blocking && check.status === 'failed'),
    ).toEqual([]);

    const first = await verifySelf({ root });
    expect(first.gates).toBe('executed');
    expect(first.dependencies).toEqual(['stitchdevkit']);
    const second = await verifySelf({ root });
    expect(second.gates).toBe('reused');

    const selfState = await inspectSelf({ root });
    expect(selfState.dependencies).toEqual([
      expect.objectContaining({
        name: 'stitchdevkit',
        version: '0.293.1',
        sourceSha: null,
        artifactSha256: null,
        integrity: VALID_INTEGRITY,
        state: 'verified',
        details: [],
      }),
    ]);

    const proof = await inspectConsumerGateProof({ root });
    expect(proof.status).toBe('verified');

    const cliDoctor = await runProcess(
      [process.execPath, DOCTOR_CLI, root, '--json'],
      root,
      { timeoutMs: 30_000 },
    );
    expect(cliDoctor.exitCode, cliDoctor.stderr).toBe(0);
    const doctorJson = JSON.parse(cliDoctor.stdout);
    expect(
      doctorJson.checks.find((check: { id: string }) => check.id === 'installed-release'),
    ).toMatchObject({ status: 'passed' });
    expect(
      doctorJson.checks.find((check: { id: string }) => check.id === 'sdk-dependencies'),
    ).toMatchObject({ status: 'passed' });

    const cliVerify = await runProcess([process.execPath, VERIFY_CLI, root], root, {
      timeoutMs: 30_000,
    });
    expect(cliVerify.exitCode, cliVerify.stderr).toBe(0);
    expect(JSON.parse(cliVerify.stdout)).toMatchObject({
      source: 'npm',
      version: '0.293.1',
      integrity: VALID_INTEGRITY,
    });

    const cliGate = await runProcess(
      [process.execPath, VERIFY_CLI, '--gate', root],
      root,
      { timeoutMs: 30_000, environmentWith: { DEVKIT_GATE_ADMITTED: '1' } },
    );
    expect(cliGate.exitCode, cliGate.stderr).toBe(0);
    const gateJson = JSON.parse(cliGate.stdout);
    expect(gateJson.gates).toBe('reused');
    expect(gateJson.state.dependencies[0].state).toBe('verified');
  });

  test('passes installed-release and sdk-dependencies in doctor even before .devkit/gate.json exists', async () => {
    const root = await createNpmConsumer({ includeGate: false });
    const result = await doctorConsumer({ root });
    expect(result.state).toBe('adopted-unverified');
    expect(result.ready).toBeFalse();
    expect(result.checks.find((check) => check.id === 'installed-release')).toMatchObject(
      { status: 'passed' },
    );
    expect(result.checks.find((check) => check.id === 'sdk-dependencies')).toMatchObject({
      status: 'passed',
    });
    expect(result.checks.find((check) => check.id === 'gate-declaration')).toMatchObject({
      status: 'failed',
      blocking: true,
    });
  });

  test('accepts a workspace monorepo when all declaring manifests share the same exact pin', async () => {
    const root = await createNpmConsumer({
      workspaces: { 'packages/app': { spec: '0.293.1' } },
    });
    const release = await verifyInstalledRelease({ root });
    expect(release.source).toBe('npm');
    expect(release.packageFiles).toEqual(['package.json', 'packages/app/package.json']);
    const doctor = await doctorConsumer({ root });
    expect(doctor.checks.find((check) => check.id === 'installed-release')).toMatchObject(
      { status: 'passed' },
    );
    expect(doctor.checks.find((check) => check.id === 'sdk-dependencies')).toMatchObject({
      status: 'passed',
    });
  });

  test('refuses node_modules version mismatch at root and in nested workspace node_modules', async () => {
    const rootMismatch = await createNpmConsumer({
      version: '0.293.1',
      installedVersion: '0.292.0',
    });
    expect(await refusalCode(verifyInstalledRelease({ root: rootMismatch }))).toBe(
      'npm-installed-version-mismatch',
    );
    await expect(verifySelf({ root: rootMismatch })).rejects.toThrow(
      'Installed release is not accepted',
    );
    const doctor = await doctorConsumer({ root: rootMismatch });
    expect(doctor.ready).toBeFalse();
    expect(doctor.checks.find((check) => check.id === 'installed-release')).toMatchObject(
      { status: 'failed', blocking: true },
    );
    expect(doctor.checks.find((check) => check.id === 'sdk-dependencies')).toMatchObject({
      status: 'failed',
      blocking: true,
    });

    const nestedMismatch = await createNpmConsumer({
      version: '0.293.1',
      workspaces: { 'packages/app': { spec: '0.293.1', installedVersion: '0.292.0' } },
    });
    expect(await refusalCode(verifyInstalledRelease({ root: nestedMismatch }))).toBe(
      'npm-installed-version-mismatch',
    );
  });

  test('refuses version mismatch across workspace manifests', async () => {
    const root = await createNpmConsumer({
      version: '0.293.1',
      workspaces: { 'packages/app': { spec: '0.292.0' } },
    });
    expect(await refusalCode(verifyInstalledRelease({ root }))).toBe(
      'npm-version-mismatch',
    );
    const doctor = await doctorConsumer({ root });
    expect(doctor.checks.find((check) => check.id === 'installed-release')).toMatchObject(
      { status: 'failed', blocking: true },
    );
    expect(doctor.checks.find((check) => check.id === 'sdk-dependencies')).toMatchObject({
      status: 'failed',
      blocking: true,
    });
  });

  test('refuses non-exact semver specs and duplicate dependency sections', async () => {
    for (const badSpec of ['^0.293.1', '~0.293.1', 'latest', '*', '>=0.293.1']) {
      const root = await createNpmConsumer({ spec: badSpec });
      expect(await refusalCode(verifyInstalledRelease({ root })), badSpec).toBe(
        'npm-version-not-exact',
      );
      const doctor = await doctorConsumer({ root });
      expect(
        doctor.checks.find((check) => check.id === 'installed-release')?.status,
        badSpec,
      ).toBe('failed');
    }
    const duplicated = await createNpmConsumer({ duplicateSection: true });
    expect(await refusalCode(verifyInstalledRelease({ root: duplicated }))).toBe(
      'npm-spec-invalid',
    );

    const libraryWithPeer = await createNpmConsumer({
      version: '0.293.1',
      peerDependencies: { stitchdevkit: '>=0.293.0 <1' },
    });
    const verifiedPeer = await verifyInstalledRelease({ root: libraryWithPeer });
    expect(verifiedPeer).toMatchObject({ source: 'npm', version: '0.293.1' });
    const doctorPeer = await doctorConsumer({ root: libraryWithPeer });
    expect(
      doctorPeer.checks.find((check) => check.id === 'installed-release'),
    ).toMatchObject({ status: 'passed' });
    expect(
      doctorPeer.checks.find((check) => check.id === 'managed-packages'),
    ).toMatchObject({ status: 'passed' });
    expect(
      doctorPeer.checks.find((check) => check.id === 'sdk-dependencies'),
    ).toMatchObject({ status: 'passed' });
    expect(
      doctorPeer.checks.filter((check) => check.blocking && check.status === 'failed'),
    ).toEqual([]);
  });

  test('refuses missing, invalid, mismatched or integrity-less bun.lock and missing node_modules', async () => {
    const noLock = await createNpmConsumer({ includeBunLock: false });
    expect(await refusalCode(verifyInstalledRelease({ root: noLock }))).toBe(
      'npm-lockfile-missing',
    );

    const badLock = await createNpmConsumer();
    await writeFile(path.join(badLock, 'bun.lock'), '{ invalid jsonc');
    expect(await refusalCode(verifyInstalledRelease({ root: badLock }))).toBe(
      'npm-lockfile-invalid',
    );

    const wrongResolved = await createNpmConsumer({ lockResolvedVersion: '0.292.0' });
    expect(await refusalCode(verifyInstalledRelease({ root: wrongResolved }))).toBe(
      'npm-lockfile-mismatch',
    );

    // An archive put in by `overrides` carries no record of its tree: the refusal names the preview form.
    const overriddenToArchive = await createNpmConsumer({
      rootOverrides: { stitchdevkit: 'file:./vendor/stitchdevkit-0.293.1.tgz' },
      lockResolvedVersion: './vendor/stitchdevkit-0.293.1.tgz',
    });
    const archiveRefusal = await verifyInstalledRelease({
      root: overriddenToArchive,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(archiveRefusal).toBeInstanceOf(InstalledReleaseRefusal);
    expect(archiveRefusal).toMatchObject({ code: 'npm-lockfile-mismatch' });
    expect(String(archiveRefusal)).toContain(
      'devkit preview add <package-dir | archive.tgz> <dir> --confirm',
    );
    expect(String(archiveRefusal)).toContain('.devkit/previews/stitchdevkit.json');
    const wrongResolvedRefusal = await verifyInstalledRelease({
      root: wrongResolved,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(String(wrongResolvedRefusal)).not.toContain('dev:deliver');

    const noIntegrity = await createNpmConsumer({ lockIntegrity: null });
    expect(await refusalCode(verifyInstalledRelease({ root: noIntegrity }))).toBe(
      'npm-lockfile-mismatch',
    );

    const noModules = await createNpmConsumer({ includeNodeModules: false });
    expect(await refusalCode(verifyInstalledRelease({ root: noModules }))).toBe(
      'npm-package-missing',
    );

    const deletedModules = await createNpmConsumer();
    await rm(path.join(deletedModules, 'node_modules/stitchdevkit'), {
      recursive: true,
      force: true,
    });
    expect(await refusalCode(verifyInstalledRelease({ root: deletedModules }))).toBe(
      'npm-package-missing',
    );
  });

  test('keeps unadopted file: archive consumers without .devkit/dependencies.json classified as not-adopted', async () => {
    const root = await createNpmConsumer({
      spec: 'file:.devkit/archives/stitchdevkit-0.293.1.tgz',
      includeGate: false,
    });
    const result = await doctorConsumer({ root });
    expect(result.state).toBe('not-adopted');
    expect(result.ready).toBeFalse();
  });

  test('prints usage and exits 0 on --help and -h for devkit doctor and devkit verify', async () => {
    for (const flag of ['--help', '-h']) {
      const doctorHelp = await runProcess([process.execPath, DOCTOR_CLI, flag], SDK_DIR, {
        timeoutMs: 30_000,
      });
      expect(doctorHelp.exitCode, doctorHelp.stderr).toBe(0);
      expect(doctorHelp.stdout).toContain('devkit doctor');

      const verifyHelp = await runProcess([process.execPath, VERIFY_CLI, flag], SDK_DIR, {
        timeoutMs: 30_000,
      });
      expect(verifyHelp.exitCode, verifyHelp.stderr).toBe(0);
      expect(verifyHelp.stdout).toContain('Usage: devkit verify');
    }
  });

  test('verifies standalone non-workspace boundaries such as scripts/release/package.json and catches drift', async () => {
    const root = await createNpmConsumer({
      standaloneBoundaries: { 'scripts/release': {} },
    });
    const release = await verifyInstalledRelease({ root });
    expect(release.source).toBe('npm');
    expect(release.packageFiles).toEqual([
      'package.json',
      'scripts/release/package.json',
    ]);
    if (release.source === 'npm') {
      expect(release.installRoots.sort()).toEqual([
        root,
        path.join(root, 'scripts/release'),
      ]);
    }
    const doctor = await doctorConsumer({ root });
    expect(doctor.checks.find((check) => check.id === 'installed-release')).toMatchObject(
      { status: 'passed' },
    );
    expect(doctor.checks.find((check) => check.id === 'sdk-dependencies')).toMatchObject({
      status: 'passed',
    });

    const skewed = await createNpmConsumer({
      standaloneBoundaries: { 'scripts/release': { spec: '0.292.0' } },
    });
    expect(await refusalCode(verifyInstalledRelease({ root: skewed }))).toBe(
      'npm-version-mismatch',
    );

    const missingBoundaryLock = await createNpmConsumer({
      standaloneBoundaries: { 'scripts/release': { includeBunLock: false } },
    });
    expect(await refusalCode(verifyInstalledRelease({ root: missingBoundaryLock }))).toBe(
      'npm-lockfile-missing',
    );

    const differentIntegrity = await createNpmConsumer({
      standaloneBoundaries: { 'scripts/release': { lockIntegrity: ALT_INTEGRITY } },
    });
    expect(await refusalCode(verifyInstalledRelease({ root: differentIntegrity }))).toBe(
      'npm-lockfile-mismatch',
    );
  });

  test('accepts lockfileVersion 0, optionalDependencies and non-hoisted workspace keys while rejecting lock drift and external symlinks', async () => {
    // 1. Bun 1.2 text lockfiles use lockfileVersion: 0.
    const lockV0 = await createNpmConsumer({
      lockfileVersion: 0,
      section: 'optionalDependencies',
    });
    expect((await verifyInstalledRelease({ root: lockV0 })).source).toBe('npm');

    // 2. Non-hoisted workspace package key `@sample/app/stitchdevkit` in bun.lock.
    const nonHoisted = await createNpmConsumer({
      workspaces: { 'packages/app': { spec: '0.293.1' } },
      extraLockPackages: {
        '@sample/app/stitchdevkit': ['stitchdevkit@0.293.1', '', {}, VALID_INTEGRITY],
      },
    });
    expect((await verifyInstalledRelease({ root: nonHoisted })).source).toBe('npm');

    // 3. Section drift and stale lock.workspaces entries fail closed.
    const sectionDrift = await createNpmConsumer({
      section: 'devDependencies',
      lockSection: 'dependencies',
    });
    expect(await refusalCode(verifyInstalledRelease({ root: sectionDrift }))).toBe(
      'npm-lockfile-mismatch',
    );

    const staleWorkspaceLock = await createNpmConsumer({
      extraLockWorkspaces: {
        'packages/removed': {
          name: '@sample/removed',
          devDependencies: { stitchdevkit: '0.293.1' },
        },
      },
    });
    expect(await refusalCode(verifyInstalledRelease({ root: staleWorkspaceLock }))).toBe(
      'npm-lockfile-mismatch',
    );

    // 4. Conflicting nested copy in lock.packages fails closed.
    const conflictingNested = await createNpmConsumer({
      extraLockPackages: {
        'other/stitchdevkit': ['stitchdevkit@0.292.0', '', {}, VALID_INTEGRITY],
      },
    });
    expect(await refusalCode(verifyInstalledRelease({ root: conflictingNested }))).toBe(
      'npm-lockfile-mismatch',
    );

    // 5. Parent directory node_modules above consumer root is never walked into.
    const parent = await tempRoot('devkit-parent-guard-');
    await writeInstalledPackage(path.join(parent, 'node_modules/stitchdevkit'), {
      name: 'stitchdevkit',
      version: '0.293.1',
      type: 'module',
    });
    const child = path.join(parent, 'consumer');
    await mkdir(child, { recursive: true });
    await writeFile(
      path.join(child, 'package.json'),
      `${JSON.stringify({ name: 'child', private: true, devDependencies: { stitchdevkit: '0.293.1' } })}\n`,
    );
    await writeFile(
      path.join(child, 'bun.lock'),
      `${JSON.stringify({
        lockfileVersion: 2,
        workspaces: {
          '': { name: 'child', devDependencies: { stitchdevkit: '0.293.1' } },
        },
        packages: { stitchdevkit: ['stitchdevkit@0.293.1', '', {}, VALID_INTEGRITY] },
      })}\n`,
    );
    expect(await refusalCode(verifyInstalledRelease({ root: child }))).toBe(
      'npm-package-missing',
    );

    // 6. Symlink escaping consumer root (e.g. bun link) is rejected.
    const externalPkg = await tempRoot('devkit-external-link-');
    await writeInstalledPackage(externalPkg, {
      name: 'stitchdevkit',
      version: '0.293.1',
      type: 'module',
    });
    const linked = await createNpmConsumer({ includeNodeModules: false });
    await mkdir(path.join(linked, 'node_modules'), { recursive: true });
    await symlink(externalPkg, path.join(linked, 'node_modules/stitchdevkit'));
    expect(await refusalCode(verifyInstalledRelease({ root: linked }))).toBe(
      'npm-installed-version-mismatch',
    );
  });

  test('executes fresh CLI devkit verify --gate, enforces SDK override checks, and respects explicit publicKeyPem in doctor', async () => {
    // Fresh unattested npm consumer -> CLI devkit verify --gate executes gates and writes attestation.
    const fresh = await createNpmConsumer();
    const freshGate = await runProcess(
      [process.execPath, VERIFY_CLI, '--gate', fresh],
      fresh,
      { timeoutMs: 30_000, environmentWith: { DEVKIT_GATE_ADMITTED: '1' } },
    );
    expect(freshGate.exitCode, freshGate.stderr).toBe(0);
    const gateJson = JSON.parse(freshGate.stdout);
    expect(gateJson.gates).toBe('executed');
    expect(gateJson.state.dependencies[0].state).toBe('verified');

    // SDK override failure happens inside assertNpmConsumerSdkDependencies even when installed-release passes.
    const overridden = await createNpmConsumer({
      rootOverrides: { 'sample-sdk-dep': '2.0.0' },
    });
    const overriddenDoctor = await doctorConsumer({ root: overridden });
    expect(
      overriddenDoctor.checks.find((check) => check.id === 'installed-release')?.status,
    ).toBe('passed');
    expect(
      overriddenDoctor.checks.find((check) => check.id === 'sdk-dependencies'),
    ).toMatchObject({ status: 'failed', blocking: true });

    // managed-packages fails when npm manifest pin is non-exact.
    const badRange = await createNpmConsumer({ spec: '^0.293.1' });
    const badRangeDoctor = await doctorConsumer({ root: badRange });
    expect(
      badRangeDoctor.checks.find((check) => check.id === 'managed-packages'),
    ).toMatchObject({ status: 'failed', blocking: true });

    // Explicit publicKeyPem forces origin-suite classification (not-adopted without crashing with raw ENOENT).
    for (const includeGate of [true, false]) {
      const npmRepo = await createNpmConsumer({ includeGate });
      const withKey = await doctorConsumer({
        root: npmRepo,
        publicKeyPem: '-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----\n',
      });
      expect(withKey.state).toBe('not-adopted');
      expect(withKey.ready).toBeFalse();
    }
  });

  test('devkit doctor CLI accepts positional root before or after flags and refuses extra positional arguments', async () => {
    const repo = await createNpmConsumer();
    const rootFirst = await runProcess(
      [process.execPath, DOCTOR_CLI, '.', '--json'],
      repo,
      {
        timeoutMs: 30_000,
      },
    );
    const flagFirst = await runProcess(
      [process.execPath, DOCTOR_CLI, '--json', '.'],
      repo,
      {
        timeoutMs: 30_000,
      },
    );
    expect(rootFirst.exitCode, rootFirst.stderr).toBe(0);
    expect(flagFirst.exitCode, flagFirst.stderr).toBe(0);
    expect(JSON.parse(flagFirst.stdout)).toEqual(JSON.parse(rootFirst.stdout));

    const explicitPathAfterFlag = await runProcess(
      [process.execPath, DOCTOR_CLI, '--json', repo],
      SDK_DIR,
      { timeoutMs: 30_000 },
    );
    expect(explicitPathAfterFlag.exitCode, explicitPathAfterFlag.stderr).toBe(0);
    expect(JSON.parse(explicitPathAfterFlag.stdout)).toEqual(
      JSON.parse(rootFirst.stdout),
    );

    const extraPositional = await runProcess(
      [process.execPath, DOCTOR_CLI, '--json', '.', 'extra-root'],
      repo,
      { timeoutMs: 30_000 },
    );
    expect(extraPositional.exitCode).not.toBe(0);
    expect(extraPositional.stderr).toContain('Unknown argument: extra-root');

    const missingSuitePath = await runProcess(
      [process.execPath, DOCTOR_CLI, '--suite', '--json'],
      repo,
      { timeoutMs: 30_000 },
    );
    expect(missingSuitePath.exitCode).not.toBe(0);
    expect(missingSuitePath.stderr).toContain('--suite requires a manifest path');
  });

  test('devkit doctor does not misclassify nested starter template boundaries as releaseRoot in a library monorepo', async () => {
    const libraryMonorepo = await createNpmConsumer({
      standaloneBoundaries: { 'packages/starter/template': {} },
    });
    const doctor = await doctorConsumer({ root: libraryMonorepo });
    expect(doctor.checks.find((check) => check.id === 'release-engine')).toMatchObject({
      status: 'passed',
      detail: expect.stringContaining('not released by the DevKit engine'),
    });
    expect(doctor.checks.filter((check) => check.id.startsWith('layout'))).toEqual([]);

    // Negative control: a real scripts/release boundary beside the nested template still runs layout checks.
    const appWithTemplate = await createNpmConsumer({
      standaloneBoundaries: {
        'packages/starter/template': {},
        'scripts/release': {},
      },
    });
    const appDoctor = await doctorConsumer({ root: appWithTemplate });
    expect(
      appDoctor.checks.find((check) => check.id === 'layout-canonical-scripts'),
    ).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('deploy'),
    });
  });
});
