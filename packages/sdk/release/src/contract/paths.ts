import { z } from 'zod';
import { isAbsolutePath } from '../../../src/absolute-path.ts';

/** Pure POSIX path normalization matching `path.posix.normalize` without `node:path`. */
export function normalizePosixPath(value: string): string {
  if (value.length === 0) return '.';
  const absolute = value.startsWith('/');
  const trailingSlash = value.endsWith('/');
  const segments: string[] = [];
  for (const part of value.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') segments.pop();
      else if (!absolute) segments.push('..');
    } else {
      segments.push(part);
    }
  }
  let out = segments.join('/');
  if (!out && !absolute) out = '.';
  if (out && trailingSlash) out += '/';
  return (absolute ? '/' : '') + out;
}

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
