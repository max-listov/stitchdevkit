import {
  FileChangedWhileHashingError,
  fileSha256OrNull,
} from '../../../src/file-sha256.ts';
import { statOrNull } from '../../../src/fs-presence.ts';
import { createPathWatch } from '../../../src/path-watch.ts';

/**
 * Tracks content digests of lockfiles using `size:mtimeMs` as a fast stat stamp and SHA-256
 * verification when metadata moves, avoiding false restarts on no-op installs.
 */
export interface LockfileState {
  readonly file: string;
  readonly stamp: string | null;
  readonly digest: string | null;
}

export interface LockfileWatchOptions {
  readonly settleMs?: number;
  readonly onError?: (error: unknown) => void;
  /** How a file is compared with what was read before; a test puts a writer in its way. */
  readonly compare?: typeof checkLockfileChanged;
}

export interface LockfileWatcher {
  stop(): void;
}

async function readStamp(file: string): Promise<string | null> {
  const metadata = await statOrNull(file);
  return metadata === null ? null : `${metadata.size}:${metadata.mtimeMs}`;
}

export async function readLockfileState(file: string): Promise<LockfileState> {
  /* The stamp first: the other way round a write between the two would hide behind its own stamp. */
  const stamp = await readStamp(file);
  return { file, stamp, digest: await fileSha256OrNull(file) };
}

/** Re-stat and hash only when `size:mtimeMs` changed; reports whether content actually differs. */
export async function checkLockfileChanged(
  before: LockfileState,
): Promise<{ readonly state: LockfileState; readonly changed: boolean }> {
  const stamp = await readStamp(before.file);
  if (stamp === before.stamp) return { state: before, changed: false };
  const digest = await fileSha256OrNull(before.file);
  return {
    state: { file: before.file, stamp, digest },
    changed: digest !== before.digest,
  };
}

/**
 * Invoke `onChange` once after the content of one of `files` changed and nothing was written to them for
 * `settleMs` (default 2 000 ms), so an install in progress does not trigger a premature restart. Whoever writes a
 * file wakes the watch; between writes it does nothing.
 */
export async function watchLockfiles(
  files: readonly string[],
  onChange: (file: string) => void,
  options: LockfileWatchOptions = {},
): Promise<LockfileWatcher> {
  const settleMs = options.settleMs ?? 2_000;
  const compare = options.compare ?? checkLockfileChanged;
  let changed: string | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking = Promise.resolve();
  let states: LockfileState[] = [];

  const stop = (): void => {
    stopped = true;
    clearTimeout(timer);
    watch.close();
  };
  const settled = async (): Promise<void> => {
    await check();
    if (stopped || changed === null || timer !== undefined) return;
    const file = changed;
    stop();
    onChange(file);
  };
  /** A file somebody is writing has no content yet. Its last event may be behind us, so it is asked again. */
  const compared = async (state: LockfileState) => {
    try {
      return { ...(await compare(state)), beingWritten: false };
    } catch (error) {
      if (!(error instanceof FileChangedWhileHashingError)) throw error;
      return { state, changed: false, beingWritten: true };
    }
  };
  /** Every content that is new begins the wait anew. */
  const check = async (): Promise<void> => {
    const next = await Promise.all(states.map(compared));
    if (stopped) return;
    states = next.map((entry) => entry.state);
    const moved = next.find((entry) => entry.changed);
    if (moved === undefined && !next.some((entry) => entry.beingWritten)) return;
    changed = moved?.state.file ?? changed;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      queue(settled);
    }, settleMs);
    timer.unref();
  };
  const queue = (step: () => Promise<void>): void => {
    checking = checking
      .then(() => (stopped ? undefined : step()))
      .catch((error: unknown) => options.onError?.(error));
  };
  const watch = createPathWatch(() => queue(check));
  void watch.failed.then((error) => options.onError?.(error));
  await watch.update(files.map((file) => ({ path: file })));
  states = await Promise.all(
    files.map((file) =>
      readLockfileState(file).catch((error: unknown) => {
        if (!(error instanceof FileChangedWhileHashingError)) throw error;
        /* Written while the watch began: what the caller started with is not known, so it counts as changed. */
        return { file, stamp: null, digest: null };
      }),
    ),
  );
  if (states.some((state) => state.stamp === null)) queue(check);
  return { stop };
}
