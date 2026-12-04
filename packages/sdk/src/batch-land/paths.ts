import { constants, type Stats } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { CodedError } from '../coded-error.ts';
import { isMissing, lstatOrNull, statOrNull } from '../fs-presence.ts';
import { resolveThroughExistingAncestor } from '../path-ancestor.ts';

class BrokenSymlinkError extends CodedError<'broken-symlink'> {
  readonly symlinkPath: string;

  constructor(symlinkPath: string, cause: unknown) {
    super('broken-symlink', `Broken symbolic link at ${symlinkPath}`, { cause });
    this.symlinkPath = symlinkPath;
  }
}

/** Deterministic, locale-independent POSIX path comparison. */
export function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Whether `resolvedPath` is `realRoot` itself or strictly inside `realRoot`. */
function isContainedInRoot(resolvedPath: string, realRoot: string): boolean {
  if (resolvedPath === realRoot) return true;
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return resolvedPath.startsWith(prefix);
}

/** Whether two canonical directory roots are identical or one contains the other. */
export function rootsOverlap(leftReal: string, rightReal: string): boolean {
  return isContainedInRoot(rightReal, leftReal) || isContainedInRoot(leftReal, rightReal);
}

export type RootResolution =
  | { readonly ok: true; readonly realPath: string }
  | { readonly ok: false; readonly detail: string };

/** Resolve a root directory to its canonical real path and verify it is an existing directory. */
export async function resolveDirectoryRoot(
  rootPath: string,
  label: string,
): Promise<RootResolution> {
  if (rootPath.trim().length === 0)
    return { ok: false, detail: `${label} path must not be empty` };
  const resolved = path.resolve(rootPath);
  let real: string;
  try {
    real = await realpath(resolved);
  } catch (error) {
    if (isMissing(error))
      return { ok: false, detail: `${label} directory does not exist: ${resolved}` };
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      detail: `${label} directory is not accessible: ${resolved} (${reason})`,
    };
  }
  const metadata = await statOrNull(real);
  if (metadata === null || !metadata.isDirectory())
    return { ok: false, detail: `${label} is not a directory: ${real}` };
  return { ok: true, realPath: real };
}

export type InspectedContainedPath =
  | { readonly status: 'present'; readonly absolutePath: string; readonly stat: Stats }
  | { readonly status: 'absent'; readonly absolutePath: string }
  | { readonly status: 'symlink'; readonly detail: string }
  | { readonly status: 'non-regular'; readonly detail: string }
  | { readonly status: 'parent-not-directory'; readonly detail: string }
  | { readonly status: 'escapes-root'; readonly detail: string };

/**
 * Inspect `relativePath` under canonical `realRoot` without following symlinks.
 *
 * Checks every existing ancestor segment via `lstatOrNull`, resolves through the nearest
 * existing ancestor via `resolveThroughExistingAncestor` with broken-symlink refusal, and
 * verifies containment inside `realRoot` before any caller hashes or reads file bytes.
 */
export async function inspectContainedPath(
  realRoot: string,
  relativePath: string,
): Promise<InspectedContainedPath> {
  const segments = relativePath.split('/');
  let current = realRoot;

  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    if (segment === undefined) break;
    current = path.join(current, segment);
    const ancestorStat = await lstatOrNull(current);
    if (ancestorStat === null) break;
    if (ancestorStat.isSymbolicLink())
      return {
        status: 'symlink',
        detail: `ancestor segment "${segments.slice(0, index + 1).join('/')}" is a symbolic link`,
      };
    if (!ancestorStat.isDirectory())
      return {
        status: 'parent-not-directory',
        detail: `ancestor segment "${segments.slice(0, index + 1).join('/')}" is not a directory`,
      };
  }

  const candidate = path.join(realRoot, ...segments);
  const leafStat = await lstatOrNull(candidate);
  if (leafStat !== null) {
    if (leafStat.isSymbolicLink())
      return {
        status: 'symlink',
        detail: `path "${relativePath}" is a symbolic link`,
      };
    if (!leafStat.isFile())
      return {
        status: 'non-regular',
        detail: `path "${relativePath}" is not a regular file`,
      };
  }

  let resolved: string;
  try {
    resolved = await resolveThroughExistingAncestor(candidate, {
      onBrokenSymlink: (symlinkPath, cause) => new BrokenSymlinkError(symlinkPath, cause),
    });
  } catch (error) {
    if (error instanceof BrokenSymlinkError)
      return {
        status: 'symlink',
        detail: `broken symbolic link encountered at "${relativePath}"`,
      };
    throw error;
  }

  if (!isContainedInRoot(resolved, realRoot))
    return {
      status: 'escapes-root',
      detail: `resolved path for "${relativePath}" escapes root directory`,
    };

  if (leafStat === null) return { status: 'absent', absolutePath: candidate };
  return { status: 'present', absolutePath: candidate, stat: leafStat };
}

/** Read a regular file's bytes via `O_NOFOLLOW | O_NONBLOCK`, refusing symlinks and non-regular entries. */
export async function readRegularFileBytes(filePath: string): Promise<Buffer> {
  const handle = await open(
    filePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      throw new Error(`Expected regular file: ${filePath}`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}
