import path from 'node:path';
import { z } from 'zod';
import { fileSha256OrNull } from '../file-sha256.ts';
import { readDirentsOrEmpty } from '../fs-presence.ts';
import { zodIssueLine } from '../zod-issue-line.ts';
import {
  type BatchLandAddEntry,
  BatchLandError,
  type BatchLandManifest,
  BatchLandManifestSchema,
  type BatchLandObserver,
  BatchLandObserverSchema,
  type BatchLandRemoveEntry,
  type BatchLandReplaceEntry,
  batchRelativePathProblem,
} from './contract.ts';
import {
  comparePaths,
  inspectContainedPath,
  resolveDirectoryRoot,
  rootsOverlap,
} from './paths.ts';

export interface PrepareBatchLandManifestOptions {
  readonly checkoutRoot: string;
  readonly stagedRoot: string;
  readonly paths?: readonly string[];
  readonly remove?: readonly string[];
  readonly observers?: readonly BatchLandObserver[];
}

export interface PrepareBatchLandManifestResult {
  readonly manifest: BatchLandManifest;
  readonly unchanged: readonly string[];
}

function validateUniqueRelativePaths(paths: readonly string[], label: string): string[] {
  const seen = new Set<string>();
  const validated: string[] = [];
  for (const relativePath of paths) {
    const problem = batchRelativePathProblem(relativePath);
    if (problem !== null)
      throw new BatchLandError(
        'invalid-path',
        `Invalid ${label} path "${relativePath}": ${problem}`,
      );
    if (seen.has(relativePath))
      throw new BatchLandError(
        'invalid-path',
        `Duplicate ${label} path "${relativePath}"`,
      );
    seen.add(relativePath);
    validated.push(relativePath);
  }
  return validated.sort(comparePaths);
}

async function walkStagedFiles(
  realStaged: string,
  relativeDirectory: string,
  collected: string[],
): Promise<void> {
  const absoluteDirectory =
    relativeDirectory.length === 0
      ? realStaged
      : path.join(realStaged, ...relativeDirectory.split('/'));
  const entries = await readDirentsOrEmpty(absoluteDirectory);
  entries.sort((left, right) => comparePaths(left.name, right.name));

  for (const entry of entries) {
    const relativePath =
      relativeDirectory.length === 0 ? entry.name : `${relativeDirectory}/${entry.name}`;
    if (entry.name.toLowerCase() === '.git')
      throw new BatchLandError(
        'invalid-path',
        `Staged tree must not contain .git metadata: "${relativePath}"`,
      );
    if (entry.isSymbolicLink())
      throw new BatchLandError(
        'source-invalid',
        `Staged path "${relativePath}" is a symbolic link`,
      );
    if (entry.isDirectory()) {
      await walkStagedFiles(realStaged, relativePath, collected);
      continue;
    }
    if (!entry.isFile())
      throw new BatchLandError(
        'source-invalid',
        `Staged path "${relativePath}" is not a regular file`,
      );
    const problem = batchRelativePathProblem(relativePath);
    if (problem !== null)
      throw new BatchLandError(
        'invalid-path',
        `Invalid staged path "${relativePath}": ${problem}`,
      );
    collected.push(relativePath);
  }
}

async function resolveStagedFilePaths(
  realStaged: string,
  explicitPaths: readonly string[] | undefined,
): Promise<string[]> {
  if (explicitPaths !== undefined)
    return validateUniqueRelativePaths(explicitPaths, 'staged');
  const collected: string[] = [];
  await walkStagedFiles(realStaged, '', collected);
  return collected.sort(comparePaths);
}

/**
 * Inspect `stagedRoot` against `checkoutRoot` and build a validated `batch-land-manifest/v1`.
 *
 * Byte-identical files are skipped and reported in `unchanged`. Overlapping roots, symlinks,
 * `.git` paths, non-regular files and conflicting `remove` paths are refused.
 */
export async function prepareBatchLandManifest(
  options: PrepareBatchLandManifestOptions,
): Promise<PrepareBatchLandManifestResult> {
  let validatedObservers: BatchLandObserver[] | undefined;
  if (options.observers !== undefined) {
    const parsedObservers = z.array(BatchLandObserverSchema).safeParse(options.observers);
    if (!parsedObservers.success)
      throw new BatchLandError(
        'invalid-manifest',
        `Invalid observers: ${zodIssueLine(parsedObservers.error)}`,
      );
    validatedObservers = parsedObservers.data;
  }

  const checkout = await resolveDirectoryRoot(options.checkoutRoot, 'checkoutRoot');
  if (!checkout.ok) throw new BatchLandError('root-unavailable', checkout.detail);
  const staged = await resolveDirectoryRoot(options.stagedRoot, 'stagedRoot');
  if (!staged.ok) throw new BatchLandError('root-unavailable', staged.detail);
  if (rootsOverlap(checkout.realPath, staged.realPath))
    throw new BatchLandError(
      'overlapping-roots',
      `checkoutRoot (${checkout.realPath}) and stagedRoot (${staged.realPath}) must not overlap`,
    );

  const stagedPaths = await resolveStagedFilePaths(staged.realPath, options.paths);
  const removePaths = validateUniqueRelativePaths(options.remove ?? [], 'remove');

  const stagedLower = new Map<string, string>();
  for (const relPath of stagedPaths) stagedLower.set(relPath.toLowerCase(), relPath);
  for (const relPath of removePaths) {
    const collision = stagedLower.get(relPath.toLowerCase());
    if (collision !== undefined)
      throw new BatchLandError(
        'invalid-manifest',
        `Remove path "${relPath}" collides with staged path "${collision}"`,
      );
  }

  const replace: BatchLandReplaceEntry[] = [];
  const add: BatchLandAddEntry[] = [];
  const unchanged: string[] = [];

  for (const relPath of stagedPaths) {
    const stagedEntry = await inspectContainedPath(staged.realPath, relPath);
    if (stagedEntry.status !== 'present')
      throw new BatchLandError(
        'source-invalid',
        stagedEntry.status === 'absent'
          ? `Staged file does not exist: "${relPath}"`
          : `Staged file "${relPath}" is invalid: ${stagedEntry.detail}`,
      );
    const sourceSha256 = await fileSha256OrNull(stagedEntry.absolutePath);
    if (sourceSha256 === null)
      throw new BatchLandError(
        'source-invalid',
        `Staged file vanished while hashing: "${relPath}"`,
      );

    const liveEntry = await inspectContainedPath(checkout.realPath, relPath);
    if (liveEntry.status === 'absent') {
      add.push({ path: relPath, sourceSha256 });
      continue;
    }
    if (liveEntry.status !== 'present')
      throw new BatchLandError(
        'target-invalid',
        `Live target "${relPath}" is invalid: ${liveEntry.detail}`,
      );

    const liveSha256 = await fileSha256OrNull(liveEntry.absolutePath);
    if (liveSha256 === null)
      throw new BatchLandError(
        'target-invalid',
        `Live target vanished while hashing: "${relPath}"`,
      );
    if (liveSha256 === sourceSha256) {
      unchanged.push(relPath);
    } else {
      replace.push({ path: relPath, expectedSha256: liveSha256, sourceSha256 });
    }
  }

  const remove: BatchLandRemoveEntry[] = [];
  for (const relPath of removePaths) {
    const liveEntry = await inspectContainedPath(checkout.realPath, relPath);
    if (liveEntry.status !== 'present')
      throw new BatchLandError(
        'target-invalid',
        liveEntry.status === 'absent'
          ? `Remove target does not exist in checkout: "${relPath}"`
          : `Remove target "${relPath}" is invalid: ${liveEntry.detail}`,
      );
    const liveSha256 = await fileSha256OrNull(liveEntry.absolutePath);
    if (liveSha256 === null)
      throw new BatchLandError(
        'target-invalid',
        `Remove target vanished while hashing: "${relPath}"`,
      );
    remove.push({ path: relPath, expectedSha256: liveSha256 });
  }

  const candidate = {
    schema: 'batch-land-manifest/v1',
    replace,
    add,
    remove,
    ...(validatedObservers !== undefined ? { observers: validatedObservers } : {}),
  };
  const parsed = BatchLandManifestSchema.safeParse(candidate);
  if (!parsed.success)
    throw new BatchLandError(
      'invalid-manifest',
      `Prepared manifest failed validation: ${zodIssueLine(parsed.error)}`,
    );

  return { manifest: parsed.data, unchanged };
}
