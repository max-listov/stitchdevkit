import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { isMissing, readDirentsOrEmpty } from '../../src/fs-presence.ts';

const BINARY_SNIFF_BYTES = 8 * 1024;
const MAX_TEXT_FILE_BYTES = 8 * 1024 * 1024;

const SKIP_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  'vendor',
  '.tsbuildinfo',
]);

const SKIP_BASENAMES = new Set([
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
]);

/** A path no reader of the source looks at: installed, built or generated. */
export function shouldSkipRelativePath(relative: string): boolean {
  const normalized = relative.replaceAll('\\', '/');
  const segments = normalized.split('/');
  if (segments.some((segment) => SKIP_DIRECTORIES.has(segment))) return true;
  const base = segments[segments.length - 1] ?? '';
  if (SKIP_BASENAMES.has(base) || base.endsWith('.map')) return true;
  return false;
}

/** The files under `relative` of a tree that is no Git repository, added to `out`. */
export async function walkPlainTree(
  root: string,
  relative: string,
  out: string[],
): Promise<void> {
  const current = relative === '' ? root : path.join(root, relative);
  for (const entry of await readDirentsOrEmpty(current)) {
    if (entry.isSymbolicLink() || SKIP_DIRECTORIES.has(entry.name)) continue;
    const next = relative === '' ? entry.name : path.posix.join(relative, entry.name);
    if (entry.isDirectory()) {
      await walkPlainTree(root, next, out);
    } else if (entry.isFile() && !shouldSkipRelativePath(next)) {
      out.push(next);
    }
  }
}

/** The names of a `-z` answer of Git. */
export function decodeNullSeparated(bytes: Uint8Array): string[] {
  return new TextDecoder('utf-8')
    .decode(bytes)
    .split('\0')
    .filter((entry) => entry.length > 0);
}

/** The text of a regular file; `null` when it is absent, binary (a NUL byte) or over 8 MiB. */
export async function readTextIfNotBinary(absolutePath: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    if (info.size === 0) return '';
    if (info.size > MAX_TEXT_FILE_BYTES) return null;
    const probeLen = Math.min(BINARY_SNIFF_BYTES, info.size);
    const probe = Buffer.allocUnsafe(probeLen);
    const first = await handle.read(probe, 0, probeLen, 0);
    if (probe.subarray(0, first.bytesRead).includes(0)) return null;
    if (first.bytesRead >= info.size) {
      return probe.subarray(0, first.bytesRead).toString('utf8');
    }
    const buffer = Buffer.allocUnsafe(info.size);
    probe.copy(buffer, 0, 0, first.bytesRead);
    let offset = first.bytesRead;
    while (offset < info.size) {
      const read = await handle.read(buffer, offset, info.size - offset, offset);
      if (read.bytesRead === 0) break;
      if (buffer.subarray(offset, offset + read.bytesRead).includes(0)) return null;
      offset += read.bytesRead;
    }
    return buffer.subarray(0, offset).toString('utf8');
  } finally {
    await handle.close();
  }
}
