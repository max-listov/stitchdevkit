import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from './fs-presence.ts';

/**
 * Resolve `target` through its nearest existing ancestor using `realpath`, preserving any
 * non-existent trailing path segments. Access and non-ENOENT filesystem errors are rethrown
 * verbatim instead of being mistaken for a missing path.
 *
 * When `onBrokenSymlink` is supplied, an existing dangling symlink stops traversal and raises
 * the caller's contract error instead of climbing to its parent directory.
 */
export async function resolveThroughExistingAncestor(
  target: string,
  options?: { onBrokenSymlink?: (symlinkPath: string, cause: unknown) => Error },
): Promise<string> {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(await realpath(current), ...missing.reverse());
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (options?.onBrokenSymlink !== undefined) {
        const entry = await lstat(current).catch((statError: unknown) => {
          /* tolerates: missing path segment while walking up to an existing ancestor. */
          if (isMissing(statError)) return null;
          throw statError;
        });
        if (entry?.isSymbolicLink()) throw options.onBrokenSymlink(current, error);
      }
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}
