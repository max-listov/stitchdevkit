import { type Dirent, lstatSync, readdirSync, type Stats } from 'node:fs';
import path from 'node:path';
import { isMissing } from './fs-presence.ts';

type DirectoryByteMode = 'stable' | 'live';
/**
 * Entries observed between two turns of the event loop.
 *
 * The walk is made of synchronous calls: on a tree of a hundred thousand entries one call is a
 * microsecond where the asynchronous one was twenty, and a leader that measures its scratch every
 * two seconds spent a third of a core on the promises alone. A long tree is walked in slices, so a
 * process that walks one still answers its signals, its timers and the child it waits for.
 */
const ENTRIES_PER_TURN = 4_096;

/**
 * A measurement that could not count a tree, with the cause that stopped it. `vanished` says the
 * cause was a name that disappeared (the name, or an ancestor that stopped being a directory) —
 * the one definition of «gone» every reader of a measurement uses.
 */
export class DirectoryBytesUnavailable extends Error {
  readonly vanished: boolean;

  constructor(file: string, cause: unknown) {
    super(`run-scratch-measurement-unavailable: ${file}`, { cause });
    this.name = 'DirectoryBytesUnavailable';
    this.vanished = missing(cause);
  }
}

const unavailable = (file: string, cause: unknown) =>
  new DirectoryBytesUnavailable(file, cause);
const sameDirectory = (observed: Stats | null, expected: Stats) =>
  observed?.isDirectory() &&
  !observed.isSymbolicLink() &&
  observed.dev === expected.dev &&
  observed.ino === expected.ino;
/** A path is gone when the name vanished or an ancestor stopped being a directory. */
const missing = (cause: unknown) =>
  cause instanceof Error &&
  'code' in cause &&
  (isMissing(cause) || cause.code === 'ENOTDIR');
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

function yieldWithDelay(delayMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, delayMs);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
  });
}

interface DirectoryByteOptions {
  mode?: DirectoryByteMode;
  /** Optional cooperative timer yield in milliseconds so long background walks never starve socket I/O. */
  yieldDelayMs?: number;
  /** Entries processed between yields; defaults to 4,096. */
  entriesPerTurn?: number;
  /** Cancels the walk on the next turn when the owning service shuts down. */
  signal?: AbortSignal;
}

/**
 * Logical bytes of a tree, or an `unavailable` refusal that carries the cause.
 *
 * A file with several names (hard links: a local clone shares its object files, a copied
 * release tree shares its dependencies) is counted once, by device and inode, like `du`:
 * a further name writes no bytes, and counting it per name made a run look three times as
 * large as the disk it filled.
 *
 * A measurement that cannot read a directory never answers zero: a size ceiling fed a
 * zero skips its protection exactly when the tree is the one that grew. `live` mode
 * reconciles entries that vanish while a run is writing, but only after a second
 * observation proves the disappearance; root identity and IO failures always refuse.
 * An unreadable subdirectory (permission denied) refuses in both modes by design: its bytes
 * cannot be counted, so a ceiling over the run cannot be enforced, and a partial sum
 * presented as the size would be the false answer this refusal exists to prevent. The
 * refusal names the directory.
 *
 * Entries are observed in listing order, so the refusal a walk reports is the first one the
 * listing reaches.
 */
export async function measureDirectoryBytes(
  root: string,
  options: DirectoryByteOptions = {},
): Promise<number> {
  return scanDirectoryBytes(root, options.mode ?? 'stable', undefined, options);
}

/** A repeated observation keeps the original root identity across every scan. */
export async function createDirectoryByteMeasurement(
  root: string,
  options: DirectoryByteOptions = {},
): Promise<() => Promise<number>> {
  const identity = observe(root, (cause) => unavailable(root, cause));
  if (!sameDirectory(identity, identity))
    throw unavailable(root, new Error('run-scratch-root-not-directory'));
  return () => scanDirectoryBytes(root, options.mode ?? 'stable', identity, options);
}

/** What a path is, or the refusal `refuse` makes of why it cannot be observed. */
function observe(file: string, refuse: (cause: unknown) => Error): Stats {
  try {
    return lstatSync(file);
  } catch (cause) {
    throw refuse(cause);
  }
}

async function scanDirectoryBytes(
  root: string,
  mode: DirectoryByteMode,
  expectedRoot?: Stats,
  options: DirectoryByteOptions = {},
): Promise<number> {
  const entriesPerTurn =
    options.entriesPerTurn && options.entriesPerTurn > 0
      ? options.entriesPerTurn
      : ENTRIES_PER_TURN;
  const yieldTurn =
    options.yieldDelayMs && options.yieldDelayMs > 0
      ? () => yieldWithDelay(options.yieldDelayMs ?? 0)
      : nextTurn;
  const checkAborted = () => {
    if (options.signal?.aborted) {
      throw unavailable(root, new Error('directory-bytes-aborted'));
    }
  };
  checkAborted();
  const rootMetadata = observe(root, (cause) => unavailable(root, cause));
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink())
    throw unavailable(root, new Error('run-scratch-root-not-directory'));
  if (expectedRoot && !sameDirectory(rootMetadata, expectedRoot))
    throw unavailable(root, new Error('run-scratch-directory-changed'));
  const verifyRoot = () => {
    const observed = observe(root, (cause) => unavailable(root, cause));
    if (!sameDirectory(observed, rootMetadata))
      throw unavailable(root, new Error('run-scratch-directory-changed'));
  };
  /** Whether `cause` is a name that vanished while a live run was writing, proven by a second look. */
  const reconcileMissing = (file: string, cause: unknown): boolean => {
    if (mode !== 'live' || !missing(cause)) return false;
    verifyRoot();
    if (file === root) return false;
    // One bounded second observation confirms disappearance, rather than treating any IO error as zero.
    try {
      lstatSync(file);
    } catch (error) {
      if (!missing(error)) throw unavailable(file, error);
    }
    verifyRoot();
    // A name that is back after one miss is churn, not a failure: the next observation counts it.
    return true;
  };
  let total = 0;
  let observedEntries = 0;
  const counted = new Set<string>();
  const directories = [{ directory: root, metadata: rootMetadata }];
  while (directories.length > 0) {
    const queued = directories.pop();
    if (!queued) break;
    const { directory } = queued;
    const unchanged = (): boolean => {
      let observed: Stats;
      try {
        observed = lstatSync(directory);
      } catch (cause) {
        if (reconcileMissing(directory, cause)) return false;
        throw unavailable(directory, cause);
      }
      if (sameDirectory(observed, queued.metadata)) return true;
      // A live run replaces its own subdirectories: only the root's identity is a promise. A
      // replacement directory is measured as it now is, a replacement file is no longer a tree, and
      // a symlink is how a tree is hidden, so it refuses.
      if (mode === 'live' && directory !== root && !observed.isSymbolicLink()) {
        if (!observed.isDirectory()) return false;
        queued.metadata = observed;
        return true;
      }
      throw unavailable(directory, new Error('run-scratch-directory-changed'));
    };
    if (!unchanged()) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (cause) {
      if (reconcileMissing(directory, cause)) continue;
      throw unavailable(directory, cause);
    }
    if (!unchanged()) continue;
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !(entry.isFile() || entry.isDirectory())) continue;
      const file = path.join(directory, entry.name);
      let metadata: Stats;
      try {
        metadata = lstatSync(file);
      } catch (cause) {
        if (reconcileMissing(file, cause)) continue;
        throw unavailable(file, cause);
      }
      if (metadata.isSymbolicLink())
        throw unavailable(file, new Error('run-scratch-file-changed'));
      // `stable` refuses an entry that changed kind since it was listed; `live` trusts what it sees now.
      if (
        mode === 'stable' &&
        (entry.isFile() ? !metadata.isFile() : !metadata.isDirectory())
      )
        throw unavailable(file, new Error('run-scratch-file-changed'));
      if (metadata.isFile()) {
        const identity = `${metadata.dev}:${metadata.ino}`;
        if (metadata.nlink > 1 && counted.has(identity)) continue;
        if (metadata.nlink > 1) counted.add(identity);
        total += metadata.size;
      } else if (metadata.isDirectory()) directories.push({ directory: file, metadata });
      observedEntries += 1;
      if (observedEntries % entriesPerTurn === 0) {
        await yieldTurn();
        checkAborted();
      }
    }
    unchanged();
  }
  verifyRoot();
  return total;
}
