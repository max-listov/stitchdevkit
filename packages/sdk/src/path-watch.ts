import { type FSWatcher, watch } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from './fs-presence.ts';

export interface WatchedPath {
  readonly path: string;
  /** It is a directory, and what changes in it is told: everything, or the names this accepts. */
  readonly directory?: true | ((name: string) => boolean);
}
interface Interest {
  readonly names: Set<string>;
  readonly accepts: ((name: string) => boolean)[];
}
type Watched = { watcher: FSWatcher; identity: string; interest: Interest };

const isOfInterest = ({ accepts, names }: Interest, observed: string): boolean =>
  accepts.some((accept) => accept(observed)) ||
  [...names].some((name) => pathWatchNameMatches(name, observed));

/** Atomic rename may report only its staging name; locks and acknowledgements do not wake. */
export function pathWatchNameMatches(target: string, observed: string): boolean {
  return (
    observed === target ||
    (observed.endsWith('.tmp') &&
      (observed.startsWith(`${target}.`) || observed.startsWith(`.${target}.`)))
  );
}

/**
 * Be told when one of these files or directories changes, also one that is not there yet: its directory ancestry
 * is watched too. Nothing is read by the clock. What changed before `update` returned is for the caller to read.
 */
export function createPathWatch(changed: (name: string) => void) {
  const watched = new Map<string, Watched>();
  let closed = false;
  let fail: (error: Error) => void = () => {};
  const failed = new Promise<Error>((resolve) => {
    fail = resolve;
  });
  const update = async (targets: readonly WatchedPath[]) => {
    const wanted = new Map<string, Interest>();
    const interestIn = (directory: string): Interest => {
      const known = wanted.get(directory);
      if (known !== undefined) return known;
      const interest: Interest = { names: new Set(), accepts: [] };
      wanted.set(directory, interest);
      return interest;
    };
    for (const target of targets) {
      let child = path.resolve(target.path);
      const { directory: accepts } = target;
      if (accepts !== undefined)
        interestIn(child).accepts.push(accepts === true ? () => true : accepts);
      while (path.dirname(child) !== child) {
        const parent = path.dirname(child);
        interestIn(parent).names.add(path.basename(child));
        child = parent;
      }
    }
    // Ancestors first: a directory found missing is created under a parent already watched, so its
    // creation is an event. Asked before the parent, it could appear between the two unseen.
    const ancestorsFirst = [...wanted].sort(
      ([left], [right]) => left.length - right.length,
    );
    for (const [directory, interest] of ancestorsFirst) {
      const metadata = await stat(directory).catch((error: NodeJS.ErrnoException) => {
        if (isMissing(error) || error.code === 'ENOTDIR') return null;
        throw error;
      });
      if (closed) return;
      if (!metadata?.isDirectory()) continue;
      const identity = `${metadata.dev}:${metadata.ino}`;
      const current = watched.get(directory);
      if (current?.identity === identity) {
        current.interest = interest;
        continue;
      }
      const watcher = watch(directory, (_event, filename) => {
        const entry = watched.get(directory);
        if (closed || entry === undefined) return;
        /* A change the system does not name may be any of them. */
        const name = filename?.toString() ?? '';
        if (name === '' || isOfInterest(entry.interest, name)) changed(name);
      });
      watcher.on('error', (error) => {
        if (!closed) fail(error);
      });
      watched.set(directory, { watcher, identity, interest });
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
