import { lstat, readdir, readlink } from 'node:fs/promises';
import path from 'node:path';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { compareCodeUnits } from './artifact-path.ts';

/** Upper bound for exact counting once an entry limit has already been exceeded. */
export const OUTPUT_TREE_COUNT_CEILING = 500_000;

export type OutputTreeEntry =
  | { kind: 'file'; path: string }
  | { kind: 'symlink'; path: string; target: string }
  | { kind: 'absent'; path: string }
  | { kind: 'special'; path: string };

export type OutputTreeVisitAction = 'continue' | 'stop';

export interface WalkOutputTreeOptions {
  /** Root directory that `startPaths` are resolved against. */
  root: string;
  /** Relative paths under `root` to walk in order. Defaults to `['']` (the root itself). */
  startPaths?: readonly string[] | undefined;
  /**
   * When set, stop walking once `Math.max(maxEntries + 1, OUTPUT_TREE_COUNT_CEILING)`
   * counted entries have been reached, returning `{ truncated: true }`.
   */
  maxEntries?: number | undefined;
  /**
   * Whether symlinks are read, visited and counted toward the entry ceiling.
   * When `false`, symlinks are skipped without calling `readlink` or counting them.
   * Defaults to `true`.
   */
  includeSymlinks?: boolean | undefined;
  /**
   * Whether an absent start path is reported as `{ kind: 'absent' }` instead of throwing.
   * Defaults to `false`.
   */
  allowAbsent?: boolean | undefined;
  /**
   * Called for each discovered non-directory entry.
   * Returning `'stop'` halts the walk immediately.
   */
  onEntry: (
    entry: OutputTreeEntry,
  ) =>
    | OutputTreeVisitAction
    | void
    | Promise<OutputTreeVisitAction | undefined>
    | Promise<void>;
}

export interface WalkOutputTreeResult {
  truncated: boolean;
}

/**
 * Walk one or more relative paths under `root` without following symlinks,
 * visiting directory entries in canonical UTF-16 name order and enforcing
 * `OUTPUT_TREE_COUNT_CEILING` when an entry budget is supplied.
 */
export async function walkOutputTree(
  options: WalkOutputTreeOptions,
): Promise<WalkOutputTreeResult> {
  const startPaths = options.startPaths ?? [''];
  const includeSymlinks = options.includeSymlinks ?? true;
  const allowAbsent = options.allowAbsent ?? false;
  const ceiling =
    options.maxEntries === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(options.maxEntries + 1, OUTPUT_TREE_COUNT_CEILING);
  let counted = 0;
  let truncated = false;
  let stopped = false;

  const emit = async (entry: OutputTreeEntry): Promise<void> => {
    if ((await options.onEntry(entry)) === 'stop') {
      stopped = true;
    }
  };

  const visitFile = async (relative: string): Promise<void> => {
    if (counted >= ceiling) {
      truncated = true;
      return;
    }
    counted += 1;
    await emit({ kind: 'file', path: relative });
  };

  const visitSymlink = async (relative: string, absolute: string): Promise<void> => {
    if (!includeSymlinks) return;
    if (counted >= ceiling) {
      truncated = true;
      return;
    }
    const target = await readlink(absolute);
    counted += 1;
    await emit({ kind: 'symlink', path: relative, target });
  };

  const visitDirectory = async (within: string): Promise<void> => {
    if (stopped || truncated) return;
    const directory = within === '' ? options.root : path.join(options.root, within);
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => compareCodeUnits(left.name, right.name));
    for (const entry of entries) {
      if (stopped || truncated) return;
      const relative = within === '' ? entry.name : path.join(within, entry.name);
      if (entry.isSymbolicLink()) {
        await visitSymlink(relative, path.join(options.root, relative));
        continue;
      }
      if (entry.isDirectory()) {
        await visitDirectory(relative);
        continue;
      }
      if (entry.isFile()) {
        await visitFile(relative);
        continue;
      }
      await emit({ kind: 'special', path: relative });
    }
  };

  for (const startPath of startPaths) {
    if (stopped || truncated) break;
    const absolute = startPath === '' ? options.root : path.join(options.root, startPath);
    const metadata = allowAbsent ? await lstatOrNull(absolute) : await lstat(absolute);
    if (metadata === null) {
      await emit({ kind: 'absent', path: startPath });
      continue;
    }
    if (metadata.isDirectory()) {
      await visitDirectory(startPath);
      continue;
    }
    if (startPath === '') {
      await emit({ kind: 'special', path: '.' });
      continue;
    }
    if (metadata.isSymbolicLink()) {
      await visitSymlink(startPath, absolute);
      continue;
    }
    if (metadata.isFile()) {
      await visitFile(startPath);
      continue;
    }
    await emit({ kind: 'special', path: startPath });
  }

  return { truncated };
}
