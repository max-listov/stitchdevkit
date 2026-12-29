import { type Dirent, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { isMissing } from '../../../src/fs-presence.ts';

/** Not read by a running program: hidden files, packages, tests, and what an editor leaves for a moment. */
const PASSED_OVER =
  /^(?:\..*|node_modules|.*~|.*\.(?:swp|tmp)(?:\..*)?|.*\.(?:test|spec)\.[cm]?[jt]sx?)$/;

/** Nothing to read at this path, or a file where a directory was asked for. */
const absent = (error: unknown): boolean =>
  isMissing(error) ||
  (error instanceof Error && 'code' in error && error.code === 'ENOTDIR');

/**
 * What the watched sources are now, in one value that differs when a file was written, added or removed. They
 * are read and not listened to: a listener misses a folder made a moment ago and ends at the limit of the
 * machine. Three thousand files take about 15 ms.
 */
export function sourcesNow(watched: readonly string[]): string {
  const files: string[] = [];
  const add = (file: string) => {
    try {
      const { mtimeMs, size } = statSync(file);
      files.push(`${file}\0${mtimeMs}\0${size}`);
    } catch (error) {
      /* tolerates: a file replaced while it is read is seen at the next look. */
      if (!absent(error)) throw error;
    }
  };
  const read = (directory: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (!absent(error)) throw error;
      /* A watched file, or a path nobody has made yet. */
      add(directory);
      return;
    }
    for (const entry of entries) {
      if (PASSED_OVER.test(entry.name)) continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) read(file);
      else add(file);
    }
  };
  for (const each of watched) read(each);
  return Bun.hash(files.sort().join('\n')).toString(16);
}
