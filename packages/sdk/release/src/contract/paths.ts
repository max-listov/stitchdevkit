import { z } from 'zod';
import { isAbsolutePath } from '../../../src/absolute-path.ts';
import { normalizePosixPath } from '../../../src/posix-path.ts';

/** Pure POSIX path join matching `path.posix.join` without `node:path`. */
export function joinPosixPaths(...parts: readonly string[]): string {
  const nonEmpty = parts.filter((part) => part.length > 0);
  if (nonEmpty.length === 0) return '.';
  return normalizePosixPath(nonEmpty.join('/'));
}

export const RelativePathSchema = z
  .string()
  .min(1)
  .refine((value) => !isAbsolutePath(value) && !value.split('/').includes('..'), {
    error: 'path must stay inside its configured root',
  });

/**
 * Whether `value` is a canonical normalized relative POSIX path without leading/trailing
 * whitespace, slashes, backslashes, NUL bytes, drive prefixes, or dot segments.
 */
export function isCanonicalRelativePosixPath(value: string): boolean {
  if (value.length === 0 || value.trim() !== value) return false;
  if (isAbsolutePath(value) || value.endsWith('/') || /[\\\0]/.test(value)) return false;
  if (value.split('/').some((seg) => seg === '' || seg === '.' || seg === '..'))
    return false;
  return normalizePosixPath(value) === value;
}

/** A canonical normalized POSIX relative path without leading/trailing slashes, backslashes, or dot segments. */
export const CanonicalRelativePosixPathSchema = RelativePathSchema.refine(
  isCanonicalRelativePosixPath,
  {
    error:
      'path must be a canonical normalized POSIX relative path without leading/trailing slashes, backslashes, or dot segments',
  },
);

export function getRootDirectory(relativePath: string): string {
  const [root] = relativePath.split('/');
  if (!root) throw new Error(`Relative path has no root directory: ${relativePath}`);
  return root;
}

/** Whether two canonical POSIX relative paths are equal or one nests inside the other. */
export function posixPathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}
