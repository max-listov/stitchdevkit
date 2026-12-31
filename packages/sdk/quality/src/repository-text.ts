import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { isMissing, readDirentsOrEmpty } from '../../src/fs-presence.ts';

const BINARY_SNIFF_BYTES = 8 * 1024;
const MAX_TEXT_FILE_BYTES = 8 * 1024 * 1024;

/**
 * What a walk of a tree without Git passes over by name. In a repository Git says what is output: a
 * folder of its files may be called `build` or `vendor` and is read like any other.
 */
const SKIP_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  'vendor',
  '.tsbuildinfo',
]);

const LOCK_FILES = new Set([
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
]);

/** Why no reader of the source looks at a file of this name; `null` for a file that is read. */
export function unreadByName(relative: string): string | null {
  const base = path.posix.basename(relative.replaceAll('\\', '/'));
  if (LOCK_FILES.has(base)) return 'a lock file';
  return base.endsWith('.map') ? 'a source map' : null;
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
    } else if (entry.isFile() && unreadByName(next) === null) {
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

/** The text of a file, or why it has none to read. */
export type FileText =
  | { readonly text: string }
  | { readonly unread: 'absent' | 'binary' | 'over 8 MiB' | 'not a file' };

/** The text of a regular file; `null` when it is absent, binary (a NUL byte) or over 8 MiB. */
export async function readTextIfNotBinary(absolutePath: string): Promise<string | null> {
  const read = await readFileText(absolutePath);
  return 'text' in read ? read.text : null;
}

/** Read a regular file as text; a NUL byte makes it binary. */
export async function readFileText(absolutePath: string): Promise<FileText> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissing(error)) return { unread: 'absent' };
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { unread: 'not a file' };
    if (info.size === 0) return { text: '' };
    if (info.size > MAX_TEXT_FILE_BYTES) return { unread: 'over 8 MiB' };
    const probeLen = Math.min(BINARY_SNIFF_BYTES, info.size);
    const probe = Buffer.allocUnsafe(probeLen);
    const first = await handle.read(probe, 0, probeLen, 0);
    if (probe.subarray(0, first.bytesRead).includes(0)) return { unread: 'binary' };
    if (first.bytesRead >= info.size) {
      return { text: probe.subarray(0, first.bytesRead).toString('utf8') };
    }
    const buffer = Buffer.allocUnsafe(info.size);
    probe.copy(buffer, 0, 0, first.bytesRead);
    let offset = first.bytesRead;
    while (offset < info.size) {
      const read = await handle.read(buffer, offset, info.size - offset, offset);
      if (read.bytesRead === 0) break;
      if (buffer.subarray(offset, offset + read.bytesRead).includes(0))
        return { unread: 'binary' };
      offset += read.bytesRead;
    }
    return { text: buffer.subarray(0, offset).toString('utf8') };
  } finally {
    await handle.close();
  }
}
