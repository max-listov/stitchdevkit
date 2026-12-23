import { type FSWatcher, watch } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../../src/fs-presence.ts';

type Target = { path: string; directory?: boolean };
type Watched = { watcher: FSWatcher; identity: string; names: Set<string> | null };

/** Atomic rename may report only its staging name; locks and acknowledgements do not wake. */
export function journalWatchNameMatches(target: string, observed: string): boolean {
  return (
    observed === target ||
    (observed.endsWith('.tmp') &&
      (observed.startsWith(`${target}.`) || observed.startsWith(`.${target}.`)))
  );
}

/** Watch exact paths and their directory ancestry, including journals not created yet. */
export function createReleaseJournalWatch(changed: () => void) {
  const watched = new Map<string, Watched>();
  let closed = false;
  let fail: (error: Error) => void = () => {};
  const failed = new Promise<Error>((resolve) => {
    fail = resolve;
  });
  const update = async (targets: Target[]) => {
    const wanted = new Map<string, Set<string> | null>();
    for (const target of targets) {
      let child = path.resolve(target.path);
      if (target.directory) wanted.set(child, null);
      while (path.dirname(child) !== child) {
        const parent = path.dirname(child);
        const names = wanted.get(parent);
        if (names !== null) {
          const next = names ?? new Set<string>();
          next.add(path.basename(child));
          wanted.set(parent, next);
        }
        child = parent;
      }
    }
    // Ancestors first: a directory found missing is created under a parent already watched, so its
    // creation is an event. Asked before the parent, it could appear between the two unseen.
    const ancestorsFirst = [...wanted].sort(
      ([left], [right]) => left.length - right.length,
    );
    for (const [directory, names] of ancestorsFirst) {
      const metadata = await stat(directory).catch((error: NodeJS.ErrnoException) => {
        if (isMissing(error) || error.code === 'ENOTDIR') return null;
        throw error;
      });
      if (closed) return;
      if (!metadata?.isDirectory()) continue;
      const identity = `${metadata.dev}:${metadata.ino}`;
      const current = watched.get(directory);
      if (current?.identity === identity) {
        current.names = names;
        continue;
      }
      const watcher = watch(directory, (_event, filename) => {
        const entry = watched.get(directory);
        if (
          !closed &&
          entry &&
          (filename === null ||
            filename === undefined ||
            entry.names === null ||
            [...entry.names].some((name) =>
              journalWatchNameMatches(name, filename.toString()),
            ))
        )
          changed();
      });
      watcher.on('error', (error) => {
        if (!closed) fail(error);
      });
      watched.set(directory, { watcher, identity, names });
      current?.watcher.close();
    }
    for (const [directory, entry] of watched) {
      if (!wanted.has(directory)) {
        entry.watcher.close();
        watched.delete(directory);
      }
    }
  };
  return {
    update,
    failed,
    close: () => {
      closed = true;
      for (const entry of watched.values()) entry.watcher.close();
      watched.clear();
    },
  };
}
