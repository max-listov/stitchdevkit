import { lstatSync, readdirSync, type Stats } from 'node:fs';
import path from 'node:path';
import { presenceOfSync } from '../../../src/fs-presence.ts';

/**
 * Entries observed between two turns of the event loop.
 *
 * The walk uses synchronous `readdirSync` and `lstatSync` in slices (mirroring `directory-bytes.ts`):
 * it runs immediately after `du -sk` warmed the dcache/icache, avoids per-entry promise and `Dirent`
 * churn on 100k+ file trees, and keeps at most one open directory descriptor while still yielding
 * for signals and deadlines.
 */
const ENTRIES_PER_TURN = 4_096;

/** Result of measuring the most recent modification time inside one build-directory entry. */
export type EntryWriteAge =
  | { readonly status: 'measured'; readonly writtenMs: number }
  | { readonly status: 'absent' }
  | {
      readonly status: 'unreadable';
      readonly path: string;
      readonly cause: unknown;
      readonly observedWrittenMs: number | null;
    }
  | {
      readonly status: 'budget-exceeded';
      readonly observedWrittenMs: number | null;
    };

export interface EntryWriteAgeOptions {
  /** Monotonic deadline in milliseconds from `clock`; omitted means unbounded. */
  deadlineMs?: number;
  /** Monotonic clock returning milliseconds; defaults to `performance.now`. */
  clock?: () => number;
  /** Entries observed between yields; defaults to 4,096. */
  entriesPerTurn?: number;
}

type DirectoryCheck =
  | { readonly status: 'ok' }
  | { readonly status: 'vanished' }
  | { readonly status: 'stop'; readonly outcome: EntryWriteAge };

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

const isNotDirectoryError = (cause: unknown): boolean =>
  cause instanceof Error && 'code' in cause && cause.code === 'ENOTDIR';

const sameDirectory = (observed: Stats, expected: Stats, rootDev: number): boolean =>
  observed.isDirectory() &&
  !observed.isSymbolicLink() &&
  observed.dev === rootDev &&
  observed.ino === expected.ino;

/**
 * Verify that `directory` still resolves to the exact non-symlink directory `expected` on `rootDev`.
 *
 * Guards against TOCTOU symlink swaps both immediately after `readdirSync` and after an event-loop
 * yield while scanning children of `directory`.
 */
function verifyDirectoryIdentity(
  directory: string,
  expected: Stats,
  rootDev: number,
  entry: string,
  latestMs: number,
): DirectoryCheck {
  const check = presenceOfSync(() => lstatSync(directory));
  if (check.status === 'absent') {
    return directory === entry
      ? { status: 'stop', outcome: { status: 'absent' } }
      : { status: 'vanished' };
  }
  if (check.status === 'unavailable') {
    if (directory !== entry && isNotDirectoryError(check.cause)) {
      return { status: 'vanished' };
    }
    return {
      status: 'stop',
      outcome: {
        status: 'unreadable',
        path: directory,
        cause: check.cause,
        observedWrittenMs: latestMs,
      },
    };
  }
  if (!sameDirectory(check.value, expected, rootDev)) {
    return {
      status: 'stop',
      outcome: {
        status: 'unreadable',
        path: directory,
        cause: new Error(
          check.value.isSymbolicLink()
            ? 'build-directory-entry-replaced-by-symlink'
            : check.value.dev !== rootDev
              ? 'build-directory-crosses-mount'
              : 'build-directory-entry-changed',
        ),
        observedWrittenMs: latestMs,
      },
    };
  }
  return { status: 'ok' };
}

/**
 * Most recent `mtimeMs` anywhere inside `entry`, without following symlinks or crossing mounts.
 *
 * Top-level directory `mtime` changes only when direct children are added or removed, so a build
 * tool writing deeper (`Build/Products/...`) leaves the top-level directory looking old. Walking
 * every descendant without following symlinks finds the true latest write while protecting against
 * symlink escapes, cycles, mount crossings, and active symlink swaps.
 */
export async function latestEntryWriteAge(
  entry: string,
  options: EntryWriteAgeOptions = {},
): Promise<EntryWriteAge> {
  const clock = options.clock ?? (() => performance.now());
  const deadlineMs = options.deadlineMs;
  const entriesPerTurn =
    options.entriesPerTurn && options.entriesPerTurn > 0
      ? options.entriesPerTurn
      : ENTRIES_PER_TURN;

  if (deadlineMs !== undefined && clock() >= deadlineMs) {
    return { status: 'budget-exceeded', observedWrittenMs: null };
  }

  const rootPresence = presenceOfSync(() => lstatSync(entry));
  if (rootPresence.status === 'absent') return { status: 'absent' };
  if (rootPresence.status === 'unavailable') {
    return {
      status: 'unreadable',
      path: entry,
      cause: rootPresence.cause,
      observedWrittenMs: null,
    };
  }

  const rootStat = rootPresence.value;
  let latestMs = rootStat.mtimeMs;
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return { status: 'measured', writtenMs: latestMs };
  }

  const directories: string[] = [entry];
  let observedInTurn = 0;

  const advanceSlice = async (): Promise<'continue' | 'yielded' | 'exceeded'> => {
    observedInTurn += 1;
    if (observedInTurn < entriesPerTurn) return 'continue';
    observedInTurn = 0;
    if (deadlineMs !== undefined && clock() >= deadlineMs) return 'exceeded';
    await nextTurn();
    return deadlineMs !== undefined && clock() >= deadlineMs ? 'exceeded' : 'yielded';
  };

  while (directories.length > 0) {
    if (deadlineMs !== undefined && clock() >= deadlineMs) {
      return { status: 'budget-exceeded', observedWrittenMs: latestMs };
    }
    const directory = directories.pop();
    if (!directory) break;

    const currentPresence = presenceOfSync(() => lstatSync(directory));
    if (currentPresence.status === 'absent') {
      if (directory === entry) return { status: 'absent' };
      continue;
    }
    if (currentPresence.status === 'unavailable') {
      if (directory !== entry && isNotDirectoryError(currentPresence.cause)) continue;
      return {
        status: 'unreadable',
        path: directory,
        cause: currentPresence.cause,
        observedWrittenMs: latestMs,
      };
    }

    const observed = currentPresence.value;
    if (observed.isSymbolicLink()) {
      return {
        status: 'unreadable',
        path: directory,
        cause: new Error('build-directory-entry-replaced-by-symlink'),
        observedWrittenMs: latestMs,
      };
    }
    if (observed.dev !== rootStat.dev) {
      return {
        status: 'unreadable',
        path: directory,
        cause: new Error('build-directory-crosses-mount'),
        observedWrittenMs: latestMs,
      };
    }
    if (observed.mtimeMs > latestMs) latestMs = observed.mtimeMs;
    if (!observed.isDirectory()) continue;

    const namesPresence = presenceOfSync(() => readdirSync(directory));
    if (namesPresence.status === 'absent') {
      if (directory === entry) return { status: 'absent' };
      continue;
    }
    if (namesPresence.status === 'unavailable') {
      if (directory !== entry && isNotDirectoryError(namesPresence.cause)) continue;
      return {
        status: 'unreadable',
        path: directory,
        cause: namesPresence.cause,
        observedWrittenMs: latestMs,
      };
    }

    const afterRead = verifyDirectoryIdentity(
      directory,
      observed,
      rootStat.dev,
      entry,
      latestMs,
    );
    if (afterRead.status === 'stop') return afterRead.outcome;
    if (afterRead.status === 'vanished') continue;

    const afterDirStep = await advanceSlice();
    if (afterDirStep === 'exceeded') {
      return { status: 'budget-exceeded', observedWrittenMs: latestMs };
    }
    if (afterDirStep === 'yielded') {
      const afterYield = verifyDirectoryIdentity(
        directory,
        observed,
        rootStat.dev,
        entry,
        latestMs,
      );
      if (afterYield.status === 'stop') return afterYield.outcome;
      if (afterYield.status === 'vanished') continue;
    }

    for (const name of namesPresence.value) {
      const child = path.join(directory, name);
      const childPresence = presenceOfSync(() => lstatSync(child));
      if (childPresence.status === 'absent') continue;
      if (childPresence.status === 'unavailable') {
        if (isNotDirectoryError(childPresence.cause)) continue;
        return {
          status: 'unreadable',
          path: child,
          cause: childPresence.cause,
          observedWrittenMs: latestMs,
        };
      }
      const childStat = childPresence.value;
      if (childStat.dev !== rootStat.dev) {
        return {
          status: 'unreadable',
          path: child,
          cause: new Error('build-directory-crosses-mount'),
          observedWrittenMs: latestMs,
        };
      }
      if (childStat.mtimeMs > latestMs) latestMs = childStat.mtimeMs;
      if (childStat.isDirectory() && !childStat.isSymbolicLink()) {
        directories.push(child);
      }
      const step = await advanceSlice();
      if (step === 'exceeded') {
        return { status: 'budget-exceeded', observedWrittenMs: latestMs };
      }
      if (step === 'yielded') {
        const afterChildYield = verifyDirectoryIdentity(
          directory,
          observed,
          rootStat.dev,
          entry,
          latestMs,
        );
        if (afterChildYield.status === 'stop') return afterChildYield.outcome;
        if (afterChildYield.status === 'vanished') break;
      }
    }
  }

  return { status: 'measured', writtenMs: latestMs };
}
