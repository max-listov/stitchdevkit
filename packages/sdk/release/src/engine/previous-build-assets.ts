import type { Dirent } from 'node:fs';
import { lstat, readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import {
  type PreviousBuildAssetsManifest,
  PreviousBuildAssetsManifestSchema,
  previousBuildAssetsManifestPath,
} from '../contract/previous-build-assets-contract.ts';
import type { ReleaseProcessSchema } from '../contract/release-process.ts';
import { operatorLine } from './command-output.ts';
import { createReleaseLayout } from './layout.ts';
import { readReleaseMetadata } from './metadata.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { readPreviousBuildAssetsManifest } from './output-tree-digest.ts';
import { assertDirectoryChain } from './stages/prepare-tree.ts';

/** What one declared directory kept from the previous build. */
export interface KeptPreviousBuildAssets {
  readonly assets: string;
  readonly from: string;
  readonly files: number;
  readonly bytes: number;
  /** Entries of the previous build that are not regular files (links, sockets): never carried. */
  readonly notFiles: number;
}

type AssetProcess = Pick<
  z.infer<typeof ReleaseProcessSchema>,
  'name' | 'outputs' | 'previousBuildAssets'
>;

/** Every regular file under `root`, relative to it, and the count of entries that are not files. */
async function listRegularFiles(
  root: string,
): Promise<{ files: string[]; notFiles: number }> {
  const files: string[] = [];
  let notFiles = 0;
  const visit = async (directory: string, prefix: string): Promise<void> => {
    const entries: Dirent[] = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await visit(path.join(directory, entry.name), relative);
      else if (entry.isFile()) files.push(relative);
      else notFiles += 1;
    }
  };
  await visit(root, '');
  return { files, notFiles };
}

/**
 * Takes back what an earlier pass over this candidate inherited, so a preparation that is resumed
 * judges the build's own files again instead of counting the inherited ones among them. A listed
 * file whose bytes are not the inherited ones is the build's and stays.
 */
async function withdrawEarlierInheritance(candidateDirectory: string): Promise<void> {
  const earlier = await readPreviousBuildAssetsManifest(candidateDirectory);
  if (!earlier) return;
  for (const file of earlier.files) {
    const target = path.join(candidateDirectory, file.path);
    await assertDirectoryChain(candidateDirectory, path.dirname(target));
    const entry = await lstatOrNull(target);
    if (entry?.isFile() && sha256Hex(await readFile(target)) === file.sha256)
      await unlink(target);
  }
  await unlink(previousBuildAssetsManifestPath(candidateDirectory));
}

/** The most specific (longest) declared output strictly enclosing `assets`, or `undefined`. */
function enclosingOutputOf(
  outputs: readonly string[],
  assets: string,
): string | undefined {
  let best: string | undefined;
  for (const output of outputs) {
    if (!assets.startsWith(`${output}/`)) continue;
    if (best === undefined || output.length > best.length) best = output;
  }
  return best;
}

/**
 * Clears earlier inherited files (and orphaned manifests whose asset directory was removed by a
 * rebuild) from outputs built by this candidate before hashing them for a product publication,
 * guarding direct retries of build finalization without touching copied reused outputs.
 */
export async function withdrawEarlierPreviousBuildAssets(input: {
  processes: readonly AssetProcess[];
  releaseRoot: string;
  builtOutputs: readonly string[];
}): Promise<void> {
  const built = new Set(input.builtOutputs);
  for (const process of input.processes) {
    for (const assets of process.previousBuildAssets ?? []) {
      const output = enclosingOutputOf(process.outputs, assets);
      if (output === undefined || !built.has(output)) continue;
      const candidateDirectory = path.join(input.releaseRoot, assets);
      await assertDirectoryChain(input.releaseRoot, candidateDirectory);
      const entry = await lstatOrNull(candidateDirectory);
      if (entry?.isDirectory()) {
        await withdrawEarlierInheritance(candidateDirectory);
      } else if (entry === null) {
        const orphan = await readPreviousBuildAssetsManifest(candidateDirectory);
        if (orphan !== null) {
          await unlink(previousBuildAssetsManifestPath(candidateDirectory));
        }
      }
    }
  }
}

async function keepOneDirectory(input: {
  assets: string;
  releaseRoot: string;
  previousRoot: string;
  previousSha: string;
}): Promise<KeptPreviousBuildAssets | null> {
  const candidateDirectory = path.join(input.releaseRoot, input.assets);
  const previousDirectory = path.join(input.previousRoot, input.assets);
  await assertDirectoryChain(input.releaseRoot, candidateDirectory);
  const candidate = await lstatOrNull(candidateDirectory);
  /* The new build serves nothing from a directory it did not write; there is nothing to keep beside. */
  if (!candidate) return null;
  if (!candidate.isDirectory())
    throw new Error(
      `previous-build-assets-not-a-directory: ${input.assets} is not a directory in the candidate`,
    );
  await withdrawEarlierInheritance(candidateDirectory);
  await assertDirectoryChain(input.previousRoot, previousDirectory);
  const previous = await lstatOrNull(previousDirectory);
  if (!previous?.isDirectory()) return null;
  const inheritedByPrevious = new Set(
    (await readPreviousBuildAssetsManifest(previousDirectory))?.files.map(
      (file) => file.path,
    ) ?? [],
  );
  const listed = await listRegularFiles(previousDirectory);
  const kept: PreviousBuildAssetsManifest['files'] = [];
  for (const relative of listed.files) {
    if (inheritedByPrevious.has(relative)) continue;
    const target = path.join(candidateDirectory, relative);
    if (await lstatOrNull(target)) continue;
    const source = path.join(previousDirectory, relative);
    const [bytes, status] = await Promise.all([readFile(source), lstat(source)]);
    await mkdirExactMode(path.dirname(target), { mode: 0o755, recursive: true });
    await assertDirectoryChain(candidateDirectory, path.dirname(target));
    await writeFileExactMode(target, bytes, { mode: status.mode & 0o777, flag: 'wx' });
    kept.push({ path: relative, sha256: sha256Hex(bytes), bytes: bytes.byteLength });
  }
  if (kept.length === 0) return null;
  const manifest = PreviousBuildAssetsManifestSchema.parse({
    schema: 'previous-build-assets/v1',
    from: input.previousSha,
    files: kept,
  });
  await writeFileExactMode(
    previousBuildAssetsManifestPath(candidateDirectory),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { mode: 0o644, flag: 'wx' },
  );
  return {
    assets: input.assets,
    from: input.previousSha,
    files: kept.length,
    bytes: kept.reduce((sum, file) => sum + file.bytes, 0),
    notFiles: listed.notFiles,
  };
}

/**
 * Copies into the candidate the files of the previous build that the new build lacks, for every
 * directory a process declares in `previousBuildAssets` inside an output this candidate built.
 *
 * Only the previous build's own files are taken: the ones it inherited itself are listed in its
 * manifest and stay behind, so an asset outlives its build by exactly one build. An output carried
 * over from the serving release is the same build and is left as it is. The previous files are
 * read where the previous release served the process from, which a selective release may have
 * bound to an older release root.
 */
export async function keepPreviousBuildAssets(input: {
  processes: readonly AssetProcess[];
  releaseRoot: string;
  releasesRoot: string;
  previousSha: string | null;
  /** Where the previous release served each process from; a process absent here served from its own root. */
  previousRoots: Readonly<Record<string, string>>;
  builtOutputs: readonly string[];
}): Promise<KeptPreviousBuildAssets[]> {
  const { previousSha } = input;
  if (previousSha === null) return [];
  const built = new Set(input.builtOutputs);
  const kept: KeptPreviousBuildAssets[] = [];
  for (const process of input.processes) {
    for (const assets of process.previousBuildAssets ?? []) {
      const output = enclosingOutputOf(process.outputs, assets);
      if (output === undefined || !built.has(output)) continue;
      const previousRoot =
        input.previousRoots[process.name] ?? path.join(input.releasesRoot, previousSha);
      if (path.dirname(previousRoot) !== input.releasesRoot)
        throw new Error(
          `previous-build-assets-root-outside-releases: ${process.name} was served from ${previousRoot}`,
        );
      /* A process the serving release bound to this very root has no other build to keep. */
      if (path.resolve(previousRoot) === path.resolve(input.releaseRoot)) continue;
      const one = await keepOneDirectory({
        assets,
        releaseRoot: input.releaseRoot,
        previousRoot,
        previousSha: GitShaSchema.parse(path.basename(previousRoot)),
      });
      if (one) kept.push(one);
    }
  }
  return kept;
}

/**
 * The preparation's call: the serving release's process roots from its activation evidence, then
 * `keepPreviousBuildAssets`. Nothing is read when no process declares a directory.
 */
export async function keepPreviousBuildAssetsOfRelease(input: {
  options: ReleaseOptions;
  releaseRoot: string;
  releasesRoot: string;
  previousSha: string | null;
  builtOutputs: readonly string[];
}): Promise<KeptPreviousBuildAssets[]> {
  const { previousSha } = input;
  const processes = input.options.project.processes.filter(
    (process) => (process.previousBuildAssets ?? []).length > 0,
  );
  if (
    input.options.deploymentInstall !== undefined ||
    previousSha === null ||
    previousSha === input.options.sha ||
    processes.length === 0
  )
    return [];
  const previous = await readReleaseMetadata(
    createReleaseLayout({ ...input.options, sha: previousSha }),
  );
  const previousRoots = Object.fromEntries(
    Object.entries(previous.processActivation?.bindings ?? {}).map(([name, binding]) => [
      name,
      binding.releaseRoot,
    ]),
  );
  const kept = await keepPreviousBuildAssets({
    processes,
    releaseRoot: input.releaseRoot,
    releasesRoot: input.releasesRoot,
    previousSha,
    previousRoots,
    builtOutputs: input.builtOutputs,
  });
  for (const one of kept)
    operatorLine(
      `✓ previous build assets: ${one.assets} keeps ${one.files} file(s), ${one.bytes} bytes, of ${one.from.slice(0, 12)}${one.notFiles > 0 ? `; ${one.notFiles} entr(ies) that are not files were not carried` : ''}`,
    );
  return kept;
}
