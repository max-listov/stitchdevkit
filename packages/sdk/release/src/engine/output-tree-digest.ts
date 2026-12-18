import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { withAnchoredFilePath } from '../../../src/anchored-path.ts';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { canonicalDigest, lstatOrNull } from '../../../src/index.ts';
import { isCanonicalRelativePosixPath, posixPathsOverlap } from '../contract/paths.ts';
import {
  type OutputPreviousBuildAssetDigest,
  type PreviousBuildAssetsManifest,
  PreviousBuildAssetsManifestSchema,
  previousBuildAssetsManifestPath,
} from '../contract/previous-build-assets-contract.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { omittedRuntimeStatePaths } from './runtime-state.ts';
import { assertDirectoryChain } from './stages/prepare-tree.ts';

/** Maximum byte size accepted for `<assets>.previous-build.json`. */
export const MAX_PREVIOUS_BUILD_ASSETS_MANIFEST_BYTES = 16 * 1024 * 1024;

/** One hashed file or symlink entry encountered during DFS traversal of an output tree. */
export interface OutputTreeEntry {
  readonly path: string;
  readonly kind: 'file' | 'link';
  readonly digest: string;
  /** Exact byte length of the buffer hashed for regular files; `0` for symlinks. */
  readonly bytes: number;
}

interface RawPreviousBuildAssetsManifest {
  readonly manifest: PreviousBuildAssetsManifest;
  readonly sha256: string;
  readonly bytes: number;
}

/**
 * Walks `target` in the exact DFS pre-order (`localeCompare` per directory) used to digest
 * candidate output trees, returning each regular file and symlink without following links.
 */
export async function collectOutputEntries(
  target: string,
  options?: { assertContinue?: () => void; omitted?: ReadonlySet<string> },
): Promise<OutputTreeEntry[]> {
  const entries: OutputTreeEntry[] = [];
  const omitted = options?.omitted;
  const visit = async (entryPath: string, relativePath: string): Promise<void> => {
    options?.assertContinue?.();
    if (omitted?.has(relativePath)) return;
    const status = await lstat(entryPath);
    if (status.isSymbolicLink()) {
      entries.push({
        path: relativePath,
        kind: 'link',
        digest: sha256Hex(await readlink(entryPath)),
        bytes: 0,
      });
      return;
    }
    if (status.isFile()) {
      const content = await readFile(entryPath);
      entries.push({
        path: relativePath,
        kind: 'file',
        digest: sha256Hex(content),
        bytes: content.byteLength,
      });
      return;
    }
    if (!status.isDirectory()) {
      throw new Error(`Unsupported component output entry: ${entryPath}`);
    }
    const children = await readdir(entryPath, { withFileTypes: true });
    for (const child of children.sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      await visit(
        path.join(entryPath, child.name),
        relativePath ? `${relativePath}/${child.name}` : child.name,
      );
    }
  };
  await visit(target, '');
  return entries;
}

/** Canonical digest of output entries in their existing DFS order, omitting `bytes`. */
export function hashOutputEntries(entries: readonly OutputTreeEntry[]): string {
  return canonicalDigest(
    entries.map(({ path: entryPath, kind, digest }) => ({
      path: entryPath,
      kind,
      digest,
    })),
  );
}

/**
 * Reads a `<assets>.previous-build.json` manifest using non-blocking, `O_NOFOLLOW`, bounded,
 * stability-checked single-link reads, optionally anchored to a canonical `anchor.root`.
 */
async function readPreviousBuildAssetsManifestRaw(
  file: string,
  anchor?: { readonly root: string; readonly relativeFile: string },
): Promise<RawPreviousBuildAssetsManifest | null> {
  try {
    const readBytes = (target: string) =>
      readBoundedRegularBytes(target, MAX_PREVIOUS_BUILD_ASSETS_MANIFEST_BYTES, {
        singleLink: true,
      });
    const raw = anchor
      ? await withAnchoredFilePath(
          anchor.root,
          anchor.relativeFile.split('/').join(path.sep),
          readBytes,
        )
      : await readBytes(file);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    const manifest = PreviousBuildAssetsManifestSchema.parse(JSON.parse(text));
    return { manifest, sha256: sha256Hex(raw), bytes: raw.byteLength };
  } catch (error) {
    if (isMissing(error)) return null;
    throw new Error(`previous-build-assets-manifest-unreadable: ${file}`, {
      cause: error,
    });
  }
}

/**
 * The manifest of a release's declared directory, `null` when it inherited nothing there. A manifest
 * that is present and cannot be read refuses: reading it as absent would hand the next release the
 * inherited files as that build's own, which is the chain the manifest exists to break.
 */
export async function readPreviousBuildAssetsManifest(
  assetsDirectory: string,
): Promise<PreviousBuildAssetsManifest | null> {
  const raw = await readPreviousBuildAssetsManifestRaw(
    previousBuildAssetsManifestPath(assetsDirectory),
  );
  return raw ? raw.manifest : null;
}

/** Unique, sorted `previousBuildAssets` paths aggregated across a list of process declarations. */
export function collectPreviousBuildAssets(
  processes: ReadonlyArray<{ readonly previousBuildAssets?: readonly string[] }>,
): string[] {
  return [
    ...new Set(processes.flatMap((entry) => entry.previousBuildAssets ?? [])),
  ].sort();
}

/** All `previousBuildAssets` directories declared across every process of a project, sorted. */
export function getPreviousBuildAssets(project: RepositoryReleaseProject): string[] {
  return collectPreviousBuildAssets(project.processes);
}

function assertValidPreviousBuildAssets(
  output: string,
  previousBuildAssets: readonly string[],
): string[] {
  if (!isCanonicalRelativePosixPath(output)) {
    throw new Error(`previous-build-assets-output-invalid: ${output}`);
  }
  for (const assets of previousBuildAssets) {
    if (!isCanonicalRelativePosixPath(assets)) {
      throw new Error(`previous-build-assets-path-invalid: ${assets}`);
    }
  }
  const relevant = previousBuildAssets.filter((assets) =>
    assets.startsWith(`${output}/`),
  );
  for (let index = 0; index < relevant.length; index += 1) {
    const left = relevant[index];
    if (left === undefined) continue;
    const leftManifest = previousBuildAssetsManifestPath(left);
    for (let other = index + 1; other < relevant.length; other += 1) {
      const right = relevant[other];
      if (right === undefined) continue;
      if (
        posixPathsOverlap(left, right) ||
        posixPathsOverlap(leftManifest, right) ||
        posixPathsOverlap(left, previousBuildAssetsManifestPath(right))
      ) {
        throw new Error(`previous-build-assets-overlap: ${left}, ${right}`);
      }
    }
  }
  return relevant.sort();
}

/**
 * Walks one output tree once and derives both its served digest (matching `hashOutputTrees`) and
 * its built digest (excluding only manifest files and regular files verified by exact SHA-256 and
 * byte count against each `<assets>.previous-build.json` inside the output).
 *
 * Manifests are read and validated through `withAnchoredFilePath` + `readBoundedRegularBytes`
 * before walking the output tree so corrupt, symlinked, hardlinked, non-regular, or unexpected
 * manifests fail closed without hashing the entire output.
 */
export async function hashOutputWithPreviousBuildAssets(input: {
  root: string;
  output: string;
  runtimeStatePaths: readonly string[];
  previousBuildAssets: readonly string[];
  releaseSha?: string;
  previousSha?: string | null;
  assertContinue?: () => void;
}): Promise<OutputPreviousBuildAssetDigest & { manifestCount: number }> {
  const relevantAssets = assertValidPreviousBuildAssets(
    input.output,
    input.previousBuildAssets,
  );
  const loaded: Array<{
    readonly assets: string;
    readonly raw: RawPreviousBuildAssetsManifest;
  }> = [];
  for (const assets of relevantAssets) {
    input.assertContinue?.();
    const assetsDir = path.join(input.root, assets);
    await assertDirectoryChain(input.root, assetsDir);
    const relativeManifest = previousBuildAssetsManifestPath(assets);
    const raw = await readPreviousBuildAssetsManifestRaw(
      path.join(input.root, relativeManifest),
      { root: input.root, relativeFile: relativeManifest },
    );
    if (raw === null) continue;
    if (input.previousSha === null) {
      throw new Error(`previous-build-assets-unexpected-manifest: ${assets}`);
    }
    if (input.releaseSha !== undefined && raw.manifest.from === input.releaseSha) {
      throw new Error(`previous-build-assets-self-inheritance: ${assets}`);
    }
    if (!(await lstatOrNull(assetsDir))?.isDirectory()) {
      throw new Error(
        `previous-build-assets-not-a-directory: ${assets} is not a directory`,
      );
    }
    loaded.push({ assets, raw });
  }
  const entries = await collectOutputEntries(path.join(input.root, input.output), {
    ...(input.assertContinue ? { assertContinue: input.assertContinue } : {}),
    omitted: omittedRuntimeStatePaths(input.output, input.runtimeStatePaths),
  });
  const servedDigest = hashOutputEntries(entries);
  if (loaded.length === 0) {
    return { builtDigest: servedDigest, servedDigest, manifestCount: 0 };
  }
  const entriesByPath = new Map<string, OutputTreeEntry>();
  for (const entry of entries) entriesByPath.set(entry.path, entry);
  const verifiedOmitted = new Set<string>();
  for (const { assets, raw } of loaded) {
    const assetsRelative = path.posix.relative(input.output, assets);
    const manifestRelative = previousBuildAssetsManifestPath(assetsRelative);
    const manifestEntry = entriesByPath.get(manifestRelative);
    if (
      manifestEntry?.kind !== 'file' ||
      manifestEntry.digest !== raw.sha256 ||
      manifestEntry.bytes !== raw.bytes ||
      verifiedOmitted.has(manifestRelative)
    ) {
      throw new Error(`previous-build-assets-manifest-mismatch: ${assets}`);
    }
    verifiedOmitted.add(manifestRelative);
    for (const file of raw.manifest.files) {
      const entryRelative = `${assetsRelative}/${file.path}`;
      if (verifiedOmitted.has(entryRelative)) {
        throw new Error(`previous-build-assets-duplicate-entry: ${entryRelative}`);
      }
      const entry = entriesByPath.get(entryRelative);
      if (
        entry?.kind !== 'file' ||
        entry.digest !== file.sha256 ||
        entry.bytes !== file.bytes
      ) {
        throw new Error(`previous-build-assets-file-mismatch: ${entryRelative}`);
      }
      verifiedOmitted.add(entryRelative);
    }
  }
  const builtDigest = hashOutputEntries(
    entries.filter((entry) => !verifiedOmitted.has(entry.path)),
  );
  return { builtDigest, servedDigest, manifestCount: loaded.length };
}
