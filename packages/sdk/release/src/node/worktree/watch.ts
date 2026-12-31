import { readdirSync, statSync, watch } from 'node:fs';
import path from 'node:path';
import { AppError } from 'stitchkit/server';
import { isMissing, orNullWhenAbsentSync } from '../../../../src/fs-presence.ts';
import type { WorktreeCommand } from './read.ts';

/** Bounds are independent of the size of ignored build/dependency trees. */
const MAX_WORKTREE_WATCH_DIRECTORIES = 1_024;
const MAX_NODE_WORKTREE_WATCHES = 4_096;
const MAX_SCAN_ENTRIES = 65_536;
let allocated = 0;

export function worktreeWatchFailure(error: unknown): AppError {
  if (AppError.is(error)) return error;
  const code =
    error instanceof Error && 'code' in error ? String(error.code) : 'watch-failed';
  console.error('worktree-watch-failed:', error);
  return new AppError('WORKTREE_WATCH_UNAVAILABLE', {
    message: 'Worktree observation is unavailable',
    status: 503,
    details: { reason: code },
  });
}

type DirectoryWatchHandle = { close(): void };
type WorktreeWatchHandle = { close(): Promise<void> };
type WatchDirectory = (
  root: string,
  event: (name: string, topologyChanged?: boolean) => void,
  failed: (error: unknown) => void,
) => DirectoryWatchHandle;
const nativeWatch: WatchDirectory = (root, event, failed) => {
  const watcher = watch(root, { recursive: false }, (kind, name) => {
    if (name) event(String(name), kind === 'rename');
  });
  watcher.on('error', failed);
  return watcher;
};

/**
 * Watch relevant directories without synchronous recursive native traversal.
 * Git owns ignores; tracked parents and explicit witnesses override those ignores.
 * Directory changes coalesce into one async rescan, never an idle polling loop.
 * A rescan names what a directory it starts to watch already holds: those writes had no watch to tell of them.
 * A partial scan is not an observation: exceeding a bound closes the entire set.
 */
export async function watchWorktree(input: {
  root: string;
  git: WorktreeCommand;
  witnesses?: readonly string[];
  signal: AbortSignal;
  event: (relative: string) => void;
  failed: (error: unknown) => void;
  watchDirectory?: WatchDirectory;
  maxDirectories?: number;
}): Promise<WorktreeWatchHandle> {
  const handles = new Map<string, DirectoryWatchHandle>();
  const factory = input.watchDirectory ?? nativeWatch;
  const limit = input.maxDirectories ?? MAX_WORKTREE_WATCH_DIRECTORIES;
  let closed = false;
  let dirty = false;
  let scanning = false;
  let opened = false;
  let activeScan: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closeSync = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    input.signal.removeEventListener('abort', closeSync);
    for (const handle of handles.values()) {
      try {
        handle.close();
      } catch {
        // tolerates: closing one FSWatcher must not prevent closing the rest or updating allocated count.
      } finally {
        allocated -= 1;
      }
    }
    handles.clear();
  };
  const close = async () => {
    closeSync();
    // tolerates: an aborted scan settles after its git child exits; its failure was already routed or cancelled.
    await activeScan?.catch(() => undefined);
  };
  const fail = (error: unknown) => {
    if (closed) return;
    closeSync();
    input.failed(worktreeWatchFailure(error));
  };
  input.signal.throwIfAborted();
  const witnesses = (input.witnesses ?? []).map((at) => {
    const relative = path.relative(input.root, path.resolve(input.root, at));
    if (relative.startsWith('..') || path.isAbsolute(relative))
      throw new Error('worktree-witness-outside-root');
    return relative;
  });
  input.signal.addEventListener('abort', closeSync, { once: true });
  const neededWitness = (relative: string) =>
    witnesses.some(
      (at) =>
        at === '' ||
        at === relative ||
        at.startsWith(`${relative}${path.sep}`) ||
        relative.startsWith(`${at}${path.sep}`),
    );
  const budgetExceeded = () =>
    new AppError('WORKTREE_WATCH_LIMIT', {
      message: 'Worktree observation exceeds its directory budget',
      status: 503,
    });
  const startScan = (): Promise<void> => {
    const run = scan().finally(() => {
      if (activeScan === run) activeScan = null;
    });
    activeScan = run;
    return run;
  };
  const requestScan = () => {
    dirty = true;
    if (scanning || timer || closed) return;
    timer = setTimeout(() => {
      timer = undefined;
      void startScan().catch(fail);
    }, 120);
  };
  const acquire = (directory: string) => {
    if (handles.has(directory) || closed) return;
    if (handles.size >= limit || allocated >= MAX_NODE_WORKTREE_WATCHES)
      throw budgetExceeded();
    const handle = factory(
      directory,
      (name, topologyChanged) => {
        if (closed) return;
        const raw = path.relative(input.root, path.join(directory, name));
        const relative = raw.startsWith('..') ? path.join('.git', name) : raw;
        input.event(relative);
        if (relative.startsWith(`.git${path.sep}`)) {
          if (name === 'index' || name === 'HEAD') requestScan();
        } else if (topologyChanged || name === '.gitignore') requestScan();
      },
      fail,
    );
    if (closed) {
      handle.close();
      return;
    }
    allocated += 1;
    handles.set(directory, handle);
  };
  async function scan() {
    scanning = true;
    dirty = false;
    try {
      const tracked = await input.git(['ls-files', '--cached', '-z']);
      if (tracked.code !== 0) throw new Error('worktree-watch-tracked-unreadable');
      const parents = new Set<string>();
      for (const file of tracked.stdout.split('\0')) {
        let parent = path.dirname(file);
        while (parent !== '.' && parent !== path.dirname(parent)) {
          parents.add(parent);
          if (parents.size > limit) throw budgetExceeded();
          parent = path.dirname(parent);
        }
      }
      const desired = new Set<string>();
      // One `check-ignore` per level of the tree, not per directory: a walk is a handful of processes.
      let level = [input.root];
      let entries = 0;
      while (level.length > 0 && !closed) {
        const children: string[] = [];
        for (const directory of level) {
          if (closed) break;
          if (desired.size >= limit) throw budgetExceeded();
          const unwatched = opened && !handles.has(directory);
          // Attach before enumerating: an edit during the scan schedules a new scan.
          try {
            acquire(directory);
          } catch (error) {
            if (isMissing(error)) continue;
            throw error;
          }
          desired.add(directory);
          const listing = orNullWhenAbsentSync(() =>
            readdirSync(directory, { withFileTypes: true }),
          );
          if (!listing) continue;
          let directoryChildren = 0;
          for (const entry of listing) {
            if (closed) break;
            entries += 1;
            if (entries > MAX_SCAN_ENTRIES) throw budgetExceeded();
            if (!entry.isDirectory()) {
              if (unwatched)
                input.event(path.relative(input.root, path.join(directory, entry.name)));
              continue;
            }
            const relative = path.relative(input.root, path.join(directory, entry.name));
            if (entry.name === '.git') {
              if (directory === input.root) {
                acquire(path.join(directory, entry.name));
                desired.add(path.join(directory, entry.name));
              }
              continue;
            }
            children.push(relative);
            directoryChildren += 1;
            if (directoryChildren + desired.size > limit) throw budgetExceeded();
          }
        }
        if (children.length === 0 || closed) break;
        const ignored = await input.git(
          ['check-ignore', '--no-index', '-z', '--stdin'],
          `${children.join('\0')}\0`,
        );
        if (ignored.code !== 0 && ignored.code !== 1)
          throw new Error('worktree-watch-ignore-unreadable');
        const excluded = new Set(ignored.stdout.split('\0').filter(Boolean));
        level = children
          .filter(
            (relative) =>
              !excluded.has(relative) || parents.has(relative) || neededWitness(relative),
          )
          .map((relative) => path.join(input.root, relative));
      }
      // Linked worktrees keep HEAD and index outside the checkout.
      if (!closed && statSync(path.join(input.root, '.git')).isFile()) {
        const gitDir = await input.git(['rev-parse', '--absolute-git-dir']);
        if (gitDir.code !== 0) throw new Error('worktree-watch-git-directory-unreadable');
        const directory = gitDir.stdout.trim();
        acquire(directory);
        desired.add(directory);
      }
      for (const [directory, handle] of handles) {
        if (desired.has(directory)) continue;
        handle.close();
        allocated -= 1;
        handles.delete(directory);
      }
    } finally {
      scanning = false;
      if (dirty) requestScan();
    }
  }
  try {
    await startScan();
    opened = true;
    input.signal.throwIfAborted();
    return { close };
  } catch (error) {
    closeSync();
    if (input.signal.aborted) throw error;
    throw worktreeWatchFailure(error);
  }
}
