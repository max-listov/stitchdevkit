import { chmod, copyFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { gateInputDigest } from '../../packages/sdk/src/accountability/digests.ts';
import { readBoundedRegularFile } from '../../packages/sdk/src/bounded-file.ts';
import { fileSha256 } from '../../packages/sdk/src/file-sha256.ts';
import { ReviewTreePackageArtifactManifestSchema } from '../../packages/sdk/src/package-artifact.ts';
import { LIBRARY_BUILD_CACHE_ENVIRONMENT } from '../../packages/sdk/src/package-library-emit-cache.ts';
import {
  assertPackedPackageContract,
  WorkspacePackageSchema,
} from '../../packages/sdk/src/packed-package.ts';
import { timedFixture } from './fixture-timing.ts';
import { PREPARED_SDK_ENVIRONMENT, PreparedSdkSchema } from './prepared-sdk.ts';
import { requireProcess } from './run-process.ts';

async function sourceDigest(packageRoot: string) {
  return timedFixture('sdk-source-digest', async () =>
    gateInputDigest({
      root: path.resolve(await realpath(packageRoot), '../..'),
      excludedPaths: [],
      excludedPatterns: [],
    }),
  );
}

function qualifyArchive(packageRoot: string, archivePath: string) {
  return timedFixture('sdk-qualify-archive', () =>
    qualifiedArchive(packageRoot, archivePath),
  );
}

async function qualifiedArchive(packageRoot: string, archivePath: string) {
  const metadata = WorkspacePackageSchema.parse(
    JSON.parse(await readBoundedRegularFile(path.join(packageRoot, 'package.json'))),
  );
  const expectedStitchkitVersion = metadata.dependencies?.stitchkit;
  if (!expectedStitchkitVersion) throw new Error('Prepared SDK tool pin unavailable');
  await assertPackedPackageContract({
    archivePath,
    expectedName: metadata.name,
    expectedVersion: metadata.version,
    expectedStitchkitVersion,
  });
}

/** A real independent pack; determinism controls call this even in a prepared run. */
/**
 * A pack of a tree the run was not given. `compile` asks for a real compilation even where the
 * run keeps compiled libraries: a test of the pack's own determinism compares two compilations,
 * and a copy of the first would make it agree with itself.
 */
function freshPack(
  packageRoot: string,
  outputRoot: string,
  emit: 'cached' | 'compile' = 'cached',
) {
  return timedFixture('sdk-pack-fresh', () => packedFresh(packageRoot, outputRoot, emit));
}

async function packedFresh(
  packageRoot: string,
  outputRoot: string,
  emit: 'cached' | 'compile',
) {
  const metadata = WorkspacePackageSchema.parse(
    JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')),
  );
  await requireProcess(
    ['bun', path.join(packageRoot, 'src/package-cli.ts'), outputRoot, '--review-tree'],
    packageRoot,
    {
      timeoutMs: 120_000,
      ...(emit === 'compile'
        ? { environmentWith: { [LIBRARY_BUILD_CACHE_ENVIRONMENT]: '' } }
        : {}),
    },
  );
  const archive = `${metadata.name.replace('@', '').replace('/', '-')}-${metadata.version}.tgz`;
  const archivePath = path.join(outputRoot, archive);
  return { archivePath, manifestPath: `${archivePath}.manifest.json` };
}

/** One fixed archive is a run input; consumer state and installations are never shared. */
export async function prepareSdkFixture(
  packageRoot: string,
  outputRoot: string,
): Promise<string> {
  const before = await sourceDigest(packageRoot);
  const artifact = await freshPack(packageRoot, outputRoot);
  await qualifyArchive(packageRoot, artifact.archivePath);
  if (before !== (await sourceDigest(packageRoot)))
    throw new Error('Prepared SDK source changed during packing');
  const descriptor = PreparedSdkSchema.parse({
    packageRoot: await realpath(packageRoot),
    sourceDigest: before,
    ...artifact,
    archiveDigest: await fileSha256(artifact.archivePath),
    manifestDigest: await fileSha256(artifact.manifestPath),
  });
  const file = path.join(outputRoot, 'prepared-sdk.json');
  await writeFile(file, JSON.stringify(descriptor));
  await Promise.all([
    chmod(file, 0o600),
    chmod(artifact.archivePath, 0o444),
    chmod(artifact.manifestPath, 0o444),
  ]);
  return file;
}

/** The prepared archive and its manifest still carry the bytes the run was given. */
async function assertPreparedBytes(descriptor: z.infer<typeof PreparedSdkSchema>) {
  if (
    (await fileSha256(descriptor.archivePath)) !== descriptor.archiveDigest ||
    (await fileSha256(descriptor.manifestPath)) !== descriptor.manifestDigest
  )
    throw new Error('Prepared SDK bytes changed during the run');
  const manifest = ReviewTreePackageArtifactManifestSchema.parse(
    JSON.parse(await readBoundedRegularFile(descriptor.manifestPath)),
  );
  if (manifest.sha256 !== descriptor.archiveDigest)
    throw new Error('Prepared SDK manifest does not bind the archive');
}

async function readDescriptor(descriptorFile: string) {
  return PreparedSdkSchema.parse(
    JSON.parse(await readBoundedRegularFile(descriptorFile)),
  );
}

/**
 * The proof at the end of a run that what it was given is still what the author tree holds.
 *
 * Every case copies the run's archive and checks the archive's own bytes, which is the part a case
 * can change under its neighbours. Whether the author tree moved while the cases ran is asked once,
 * here: the tree's digest is the one the archive was packed from, the archive's bytes are the ones
 * recorded, and the archive still names and pins what the workspace's manifest declares. A run
 * that edited its own source is refused as a whole, never green on an archive of the old source.
 */
export async function assertPreparedSdkCurrent(descriptorFile: string): Promise<void> {
  const descriptor = await readDescriptor(descriptorFile);
  if ((await sourceDigest(descriptor.packageRoot)) !== descriptor.sourceDigest)
    throw new Error('Prepared SDK source changed during the run');
  await assertPreparedBytes(descriptor);
  await qualifyArchive(descriptor.packageRoot, descriptor.archivePath);
}

/**
 * Exact prepared run inputs or an independent pack for a different author graph. `repacked` packs
 * the tree again from the library the run compiled; `fresh` compiles it again as well.
 */
export async function packSdkArtifact(
  packageRoot: string,
  outputRoot: string,
  mode: 'prepared' | 'repacked' | 'fresh' = 'prepared',
) {
  const descriptorFile =
    mode === 'prepared' ? Bun.env[PREPARED_SDK_ENVIRONMENT] : undefined;
  if (!descriptorFile)
    return freshPack(packageRoot, outputRoot, mode === 'fresh' ? 'compile' : 'cached');
  const descriptor = await readDescriptor(descriptorFile);
  if ((await realpath(packageRoot)) !== descriptor.packageRoot)
    return freshPack(packageRoot, outputRoot);
  await assertPreparedBytes(descriptor);
  await mkdir(outputRoot, { recursive: true });
  const archivePath = path.join(outputRoot, path.basename(descriptor.archivePath));
  const manifestPath = `${archivePath}.manifest.json`;
  await copyFile(descriptor.archivePath, archivePath);
  await copyFile(descriptor.manifestPath, manifestPath);
  await Promise.all([chmod(archivePath, 0o644), chmod(manifestPath, 0o644)]);
  if (
    (await fileSha256(archivePath)) !== descriptor.archiveDigest ||
    (await fileSha256(manifestPath)) !== descriptor.manifestDigest
  )
    throw new Error('Prepared SDK copy failed byte verification');
  return { archivePath, manifestPath };
}

/** The owning gate runs preparation in its declared scratch environment and process group. */
if (import.meta.main) {
  const [packageRoot, outputRoot] = process.argv.slice(2);
  if (!packageRoot || !outputRoot)
    throw new Error('SDK fixture preparation paths required');
  console.log(await prepareSdkFixture(packageRoot, outputRoot));
}
