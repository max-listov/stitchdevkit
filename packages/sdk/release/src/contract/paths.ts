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

export function getRootDirectory(relativePath: string): string {
  const [root] = relativePath.split('/');
  if (!root) throw new Error(`Relative path has no root directory: ${relativePath}`);
  return root;
}
