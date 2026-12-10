import { createHash } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import {
  defineReleaseDeployConfig,
  type ReleaseDeployConfig,
} from '../src/contract/deploy-config.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const packageNames = ['dist', 'quality', 'release'];

async function writeJson(root: string, relative: string, value: unknown): Promise<void> {
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await Bun.write(target, `${JSON.stringify(value, null, 2)}\n`);
}

/** What a suite state holds: the three packages of the earlier supply, or the one current package. */
/**
 * `historical` is the three packages (receipt 4), `single` the one package whose archive git tracks
 * (receipt 4 again), `current` the layout that keeps only the signed record and the runtime graph
 * digest in the receipt (receipt 6).
 */
const SAME_RUNTIME = { active: 'a'.repeat(64), target: 'a'.repeat(64) };

export type SuiteSupply = 'historical' | 'single' | 'current';

/** A record that parses as a signed one; the engine reads its identity and never verifies it. */
function recordOf(version: string): Record<string, unknown> {
  const digest = (seed: string) => createHash('sha256').update(seed).digest('hex');
  const object = (name: string) => ({ name, sha256: digest(name), bytes: 1 });
  return {
    schemaVersion: 1,
    version,
    sourceSha: '1'.repeat(40),
    suiteDigest: digest(`suite:${version}`),
    publishedAt: '2026-08-22T00:00:00.000Z',
    expiresAt: '2027-08-22T00:00:00.000Z',
    retentionUntil: '2028-08-22T00:00:00.000Z',
    producer: { id: 'release-owner', algorithm: 'ed25519', keyId: digest('key') },
    suiteManifest: object(`stitchdevkit-${version}.manifest.json`),
    suiteAssets: [
      object(`stitchdevkit-${version}.tgz`),
      object(`stitchdevkit-${version}.tgz.manifest.json`),
    ],
    sourceArchive: {
      ...object(`source-${version}.tar.gz`),
      format: 'git-archive-tar.gz',
    },
    releaseDigest: digest(`release:${version}`),
    signature: Buffer.from('not verified here').toString('base64'),
  };
}

/** The short name, package name and archive of each package a supply holds. */
function suitePackages(supply: SuiteSupply, version: string) {
  if (supply === 'single' || supply === 'current')
    return [
      {
        name: 'devkit',
        packageName: 'stitchdevkit',
        archive: `stitchdevkit-${version}.tgz`,
        packageFiles: ['package.json', 'scripts/release/package.json'],
      },
    ];
  // Written out: these are the names and archive files of the supply as it was installed.
  return packageNames.map((name) => ({
    name,
    packageName: `@stitchdevkit/${name}`,
    archive: `stitchdevkit-${name}-${version}.tgz`,
    packageFiles:
      name === 'quality'
        ? ['package.json']
        : name === 'release'
          ? ['scripts/release/package.json']
          : ['package.json', 'scripts/release/package.json'],
  }));
}

async function writeCurrentState(
  root: string,
  version: string,
  runtimeGraphDigest: string | null,
  lockPadding: string,
): Promise<void> {
  const archive = `.devkit/archives/stitchdevkit-${version}.tgz`;
  await writeJson(root, '.devkit/dependencies.json', {
    schemaVersion: 6,
    release: recordOf(version),
    archive,
    packageFiles: ['package.json', 'scripts/release/package.json'],
    runtimeGraphDigest,
  });
  await writeJson(root, 'package.json', {
    name: 'release-fixture',
    private: true,
    type: 'module',
    devDependencies: { stitchdevkit: `file:${archive}` },
  });
  await writeJson(root, 'scripts/release/package.json', {
    name: 'release-control-plane',
    private: true,
    type: 'module',
    devDependencies: { stitchdevkit: `file:../../${archive}` },
  });
  /* `lockPadding` stands in for the unrelated resolution entries a real monorepo lockfile grows. */
  const lock = (spec: string) => ({
    lockfileVersion: 1,
    workspaces: { '': { devDependencies: { stitchdevkit: spec } } },
    packages: { stitchdevkit: [spec] },
    ...(lockPadding === '' ? {} : { paddedResolution: lockPadding }),
  });
  await writeJson(root, 'bun.lock', lock(`file:${archive}`));
  await writeJson(root, 'scripts/release/bun.lock', lock(`file:../../${archive}`));
}

async function writeSuiteState(
  root: string,
  version: string,
  archiveBytes?: Uint8Array,
  supply: SuiteSupply = 'historical',
  runtimeGraphDigest: string | null = null,
  lockPadding = '',
): Promise<void> {
  if (supply === 'current')
    return writeCurrentState(root, version, runtimeGraphDigest, lockPadding);
  const dependencies: Record<
    string,
    { packageFiles: string[]; artifactManifest: string; verification: null }
  > = {};
  const rootDependencies: Record<string, string> = {};
  const releaseDependencies: Record<string, string> = {};
  for (const { name, packageName, archive, packageFiles } of suitePackages(
    supply,
    version,
  )) {
    const manifest = `vendor/stitchdevkit/${archive}.manifest.json`;
    await Bun.write(
      path.join(root, 'vendor/stitchdevkit', archive),
      archiveBytes ?? `${name}-${version}\n`,
    );
    await writeJson(root, manifest, {
      name: packageName,
      version,
      sourceSha: '1'.repeat(40),
      archive,
      sha256: '2'.repeat(64),
    });
    dependencies[packageName] = {
      packageFiles,
      artifactManifest: manifest,
      verification: null,
    };
    if (packageFiles.includes('package.json')) {
      rootDependencies[packageName] = `file:vendor/stitchdevkit/${archive}`;
    }
    if (packageFiles.includes('scripts/release/package.json')) {
      releaseDependencies[packageName] = `file:../../vendor/stitchdevkit/${archive}`;
    }
  }
  await writeJson(root, '.devkit/dependencies.json', {
    schemaVersion: 4,
    dependencies,
  });
  await writeJson(root, 'package.json', {
    name: 'release-fixture',
    private: true,
    type: 'module',
    devDependencies: rootDependencies,
  });
  await writeJson(root, 'scripts/release/package.json', {
    name: 'release-control-plane',
    private: true,
    type: 'module',
    devDependencies: releaseDependencies,
  });
  await writeJson(root, 'bun.lock', {
    lockfileVersion: 1,
    workspaces: { '': { devDependencies: rootDependencies } },
    packages: Object.fromEntries(
      Object.entries(rootDependencies).map(([name, spec]) => [name, [spec]]),
    ),
  });
  await writeJson(root, 'scripts/release/bun.lock', {
    lockfileVersion: 1,
    workspaces: { '': { dependencies: releaseDependencies } },
    packages: Object.fromEntries(
      Object.entries(releaseDependencies).map(([name, spec]) => [name, [spec]]),
    ),
  });
}

async function removeSuiteState(
  root: string,
  version: string,
  supply: SuiteSupply = 'historical',
): Promise<void> {
  if (supply === 'current') return;
  for (const { archive } of suitePackages(supply, version)) {
    const file = path.join(root, 'vendor/stitchdevkit', archive);
    await rm(file, { force: true });
    await rm(`${file}.manifest.json`, { force: true });
  }
}

async function commit(root: string, message: string): Promise<string> {
  await runStageCommand({
    command: 'git',
    args: ['add', '-A'],
    cwd: root,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await runStageCommand({
    command: 'git',
    args: ['commit', '-m', message],
    cwd: root,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  return git(root, 'rev-parse', 'HEAD');
}

export async function createSuiteAdoptionFixture(
  input: {
    archiveBytes?: Uint8Array;
    /** The supply the active commit holds; the target holds the other when they differ. */
    active?: SuiteSupply;
    target?: SuiteSupply;
    /** What the receipts of the `current` layout state of the runtime graph; the same digest on both sides by default. */
    runtimeGraph?: { active: string | null; target: string | null };
    /** Unrelated resolution entries padding the `current` layout's lockfiles past a size bound. */
    lockPadding?: string;
    /** The candidate also edits product code; without it the candidate changes only what the update changes. */
    productChange?: boolean;
  } = {},
): Promise<{
  root: string;
  publisherRoot: string;
  activeSha: string;
  targetSha: string;
  config: ReleaseDeployConfig;
}> {
  const fixture = await createReleaseFixture();
  for (const directory of [
    'vendor/stitchdevkit',
    'packages/backend',
    'packages/frontend',
    'scripts/release',
  ]) {
    await mkdir(path.join(fixture.publisherRoot, directory), { recursive: true });
  }
  await Bun.write(
    path.join(fixture.publisherRoot, 'packages/backend/index.ts'),
    'export const backend = 1;\n',
  );
  await Bun.write(
    path.join(fixture.publisherRoot, 'packages/frontend/index.ts'),
    'export const frontend = 1;\n',
  );
  await Bun.write(
    path.join(fixture.publisherRoot, 'scripts/release/index.ts'),
    'export {};\n',
  );
  await writeSuiteState(
    fixture.publisherRoot,
    '0.2.6',
    input.archiveBytes,
    input.active ?? 'historical',
    (input.runtimeGraph ?? SAME_RUNTIME).active,
    input.lockPadding ?? '',
  );
  const activeSha = await commit(fixture.publisherRoot, 'test: establish suite N');

  await writeSuiteState(
    fixture.publisherRoot,
    '0.2.7',
    input.archiveBytes,
    input.target ?? 'historical',
    (input.runtimeGraph ?? SAME_RUNTIME).target,
    input.lockPadding ?? '',
  );
  await removeSuiteState(fixture.publisherRoot, '0.2.6', input.active ?? 'historical');
  if (input.productChange !== false)
    await Bun.write(
      path.join(fixture.publisherRoot, 'scripts/release/project-config.ts'),
      "export const suiteVersion = '0.2.7';\n",
    );
  if (input.productChange !== false)
    await Bun.write(
      path.join(fixture.publisherRoot, 'packages/backend/index.ts'),
      'export const backend = 2;\n',
    );
  const targetSha = await commit(
    fixture.publisherRoot,
    'test: adopt suite N plus backend change',
  );
  const project = boundReleaseProject({
    ...fixture.project,
    processes: fixture.project.processes.map((process) => ({
      ...process,
      outputs: ['dist/backend'],
    })),
    probes: [{ id: 'health', phase: 'post-activation', async verify() {} }],
    componentCommands: {
      gates: {
        quality: {
          executable: 'bun',
          args: ['-e', "console.log('quality')"],
          phase: 'validate',
          dependsOn: [],
        },
      },
      builds: {
        'backend-build': { executable: 'bun', args: ['-e', ''] },
        'frontend-build': { executable: 'bun', args: ['-e', ''] },
      },
    },
  });
  const config = defineReleaseDeployConfig({
    project,
    projectRoot: fixture.publisherRoot,
    artifactRoot: path.join(fixture.root, 'artifacts'),
    runnerEntrypoint: path.join(fixture.publisherRoot, 'scripts/release/index.ts'),
    componentGraph: {
      schemaVersion: 2,
      ignoredPaths: ['docs/**', '.devkit/**'],
      universalGates: ['quality'],
      universalProbes: ['health'],
      databaseInputs: ['bun.lock'],
      components: [
        {
          id: 'backend',
          inputs: ['packages/backend/**'],
          builds: ['backend-build'],
          outputs: ['dist/backend'],
          processes: ['fixture-api'],
        },
        {
          id: 'frontend',
          inputs: ['packages/frontend/**'],
          builds: ['frontend-build'],
          outputs: ['packages/frontend/.next'],
        },
      ],
    },
  });
  return { ...fixture, activeSha, targetSha, config };
}

/**
 * A commit that edits only the release configuration — the shape of change that
 * published its SHA without running a gate.
 */
export async function addControlPlaneOnlyChange(root: string): Promise<string> {
  await Bun.write(
    path.join(root, 'scripts/release/project-config.ts'),
    "export const suiteVersion = '0.2.7';\nexport const probeTimeoutMs = 5_000;\n",
  );
  return commit(root, 'test: change only the release configuration');
}

export async function addUnknownRuntimePath(root: string): Promise<string> {
  await Bun.write(path.join(root, 'unclassified-runtime.ts'), 'export {};\n');
  return commit(root, 'test: add unknown runtime path');
}

export async function addUnrelatedPackageChange(root: string): Promise<string> {
  const packageFile = path.join(root, 'package.json');
  const metadata = JSON.parse(await Bun.file(packageFile).text());
  await writeJson(root, 'package.json', {
    ...metadata,
    description: 'unrelated application metadata',
  });
  return commit(root, 'test: add unrelated package metadata');
}

export async function replacePackageConflictWithLockConflict(
  root: string,
): Promise<string> {
  const packageFile = path.join(root, 'package.json');
  const metadata = JSON.parse(await Bun.file(packageFile).text());
  const { description, ...applicationPackage } = metadata;
  if (description !== 'unrelated application metadata') {
    throw new Error('Package conflict fixture is unavailable');
  }
  await writeJson(root, 'package.json', applicationPackage);
  const lockFile = path.join(root, 'bun.lock');
  const lock = JSON.parse(await Bun.file(lockFile).text());
  await writeJson(root, 'bun.lock', { ...lock, unrelatedResolution: true });
  return commit(root, 'test: add unrelated lock resolution');
}
