import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from '../packages/sdk/src/file-sha256.ts';
import { PackageArtifactManifestSchema } from '../packages/sdk/src/package-artifact.ts';
import { qualifiedSourceTree } from '../packages/sdk/test/fixtures/qualified-suite.ts';
import { packRelease } from '../scripts/pack-release.ts';
import { runReleaseSmoke } from '../scripts/release-smoke.ts';
import { createSuiteManifest, readSuiteManifest } from '../scripts/suite-manifest.ts';
import { requireProcess, runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });
let temporaryRoot = '';
let repositoryRoot = '';
let outputRoot = '';
let version = '';

async function updatePackage(directory: string, patch: Record<string, unknown>) {
  const file = path.join(repositoryRoot, directory, 'package.json');
  const metadata = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, `${JSON.stringify({ ...metadata, ...patch }, null, 2)}\n`);
}

async function commit(message: string): Promise<void> {
  await requireProcess(['git', 'add', '.'], repositoryRoot);
  await requireProcess(['git', 'commit', '-qm', message], repositoryRoot);
}

/** A digest-valid foreign identity must reach the source guard, rather than an integrity failure. */
async function withSuiteIdentity(
  manifestPath: string,
  patch: { version?: string; sourceSha?: string },
  control: () => Promise<void>,
) {
  const suite = await readSuiteManifest(manifestPath);
  const originalSuite = await readFile(manifestPath);
  const originals = await Promise.all(
    suite.packages.map(async (entry) => {
      const file = path.join(path.dirname(manifestPath), entry.manifest);
      const bytes = await readFile(file);
      return {
        entry,
        file,
        bytes,
        metadata: PackageArtifactManifestSchema.parse(JSON.parse(bytes.toString())),
      };
    }),
  );
  try {
    const packages = [];
    for (const original of originals) {
      const metadata = { ...original.metadata, ...patch };
      await writeFile(original.file, JSON.stringify(metadata));
      packages.push({
        ...original.entry,
        version: metadata.version,
        manifestSha256: await fileSha256(original.file),
      });
    }
    await writeFile(
      manifestPath,
      JSON.stringify(
        createSuiteManifest({
          version: patch.version ?? suite.version,
          sourceSha: patch.sourceSha ?? suite.sourceSha,
          packages,
        }),
      ),
    );
    await control();
  } finally {
    await writeFile(manifestPath, originalSuite);
    for (const original of originals) await writeFile(original.file, original.bytes);
  }
}

async function reusedSuiteControls(manifestPath: string) {
  const options = { packagedConsumer: false, suiteManifestPath: manifestPath };
  await withSuiteIdentity(manifestPath, { sourceSha: 'a'.repeat(40) }, async () => {
    await expect(runReleaseSmoke(repositoryRoot, options)).rejects.toThrow(
      'Release smoke suite source differs from source HEAD',
    );
  });
  await withSuiteIdentity(manifestPath, { version: '99.0.0' }, async () => {
    await expect(runReleaseSmoke(repositoryRoot, options)).rejects.toThrow(
      'Release smoke suite version differs from source',
    );
  });
  const suite = await readSuiteManifest(manifestPath);
  const entry = suite.packages[0];
  if (!entry) throw new Error('Packed suite fixture has no artifact');
  const archive = path.join(path.dirname(manifestPath), entry.archive);
  const originalArchive = await readFile(archive);
  try {
    await writeFile(archive, 'tampered archive');
    await expect(runReleaseSmoke(repositoryRoot, options)).rejects.toThrow(
      'package archive checksum mismatch',
    );
  } finally {
    await writeFile(archive, originalArchive);
  }
  const sourceFile = path.join(repositoryRoot, 'README.md');
  const originalSource = await readFile(sourceFile);
  try {
    await writeFile(sourceFile, 'uncommitted source');
    await expect(runReleaseSmoke(repositoryRoot, options)).rejects.toThrow(
      'Release smoke source is not clean',
    );
  } finally {
    await writeFile(sourceFile, originalSource);
  }
}

beforeAll(async () => {
  temporaryRoot = await tempRoot('stitchdevkit-pack-');
  repositoryRoot = await qualifiedSourceTree(temporaryRoot);
  outputRoot = path.join(temporaryRoot, 'release');
  version = JSON.parse(
    await readFile(path.join(repositoryRoot, 'package.json'), 'utf8'),
  ).version;
  await requireProcess(['git', 'tag', `v${version}`], repositoryRoot);
});

describe('release packer', () => {
  test('builds one intact lockstep suite and rejects tag or version drift', async () => {
    const result = await packRelease({
      root: repositoryRoot,
      outputRoot,
      expectedTag: `v${version}`,
    });
    const suite = await readSuiteManifest(result.manifestPath);
    expect(suite.version).toBe(version);
    expect(suite.packages.map((entry) => entry.name)).toEqual(['stitchdevkit']);
    expect(new Set(suite.packages.map((entry) => entry.version))).toEqual(
      new Set([version]),
    );
    await reusedSuiteControls(result.manifestPath);
    await runReleaseSmoke(repositoryRoot, {
      packagedConsumer: false,
      suiteManifestPath: result.manifestPath,
    });
    await expect(packRelease({ root: repositoryRoot, outputRoot })).rejects.toThrow(
      'Release output directory is not empty',
    );
    await rm(outputRoot, { recursive: true, force: true });
    await mkdir(outputRoot, { recursive: true });

    await expect(
      packRelease({
        root: repositoryRoot,
        outputRoot,
        expectedTag: 'v99.0.0',
      }),
    ).rejects.toThrow(`Tag v99.0.0 does not match DevKit version ${version}`);

    await writeFile(path.join(repositoryRoot, 'README.md'), 'new committed state\n');
    await commit('test: move head past tag');
    await expect(
      packRelease({ root: repositoryRoot, outputRoot, expectedTag: `v${version}` }),
    ).rejects.toThrow(`Tag v${version} does not point to DevKit HEAD`);

    const rootMetadata = JSON.parse(
      await readFile(path.join(repositoryRoot, 'package.json'), 'utf8'),
    );
    await updatePackage('.', {
      devDependencies: { ...rootMetadata.devDependencies, stitchkit: '0.0.1' },
    });
    await commit('test: introduce author dependency pin drift');
    await expect(packRelease({ root: repositoryRoot, outputRoot })).rejects.toThrow(
      'does not own its qualified dependency pins',
    );

    await updatePackage('.', { devDependencies: rootMetadata.devDependencies });
    await rm(outputRoot, { recursive: true, force: true });
    await commit('test: restore author dependency pin');

    await updatePackage('packages/sdk', { version: '99.0.0' });
    await commit('test: introduce version drift');
    await expect(packRelease({ root: repositoryRoot, outputRoot })).rejects.toThrow(
      `Root version ${version} differs from 99.0.0`,
    );

    await updatePackage('packages/sdk', { version });
    await commit('test: restore owning package version');

    await mkdir(path.join(repositoryRoot, 'packages/extra'), { recursive: true });
    await writeFile(
      path.join(repositoryRoot, 'packages/extra/package.json'),
      JSON.stringify({ name: 'stitchdevkit', version }),
    );
    await commit('test: introduce extra workspace');
    await expect(packRelease({ root: repositoryRoot, outputRoot })).rejects.toThrow(
      'Workspace package set is invalid',
    );

    const unknownArguments = await runProcess(
      ['bun', 'scripts/pack-release.ts', 'one', 'two', 'three'],
      path.resolve(import.meta.dir, '..'),
    );
    expect(unknownArguments.exitCode).toBe(1);
    expect(unknownArguments.stderr).toContain('Usage: bun run pack:release');
  }, 120_000);
});
