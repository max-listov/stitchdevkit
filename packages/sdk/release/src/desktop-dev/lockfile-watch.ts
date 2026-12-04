import { fileSha256OrNull } from '../../../src/file-sha256.ts';
import { statOrNull } from '../../../src/fs-presence.ts';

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
  readonly intervalMs?: number;
  readonly settleMs?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

export interface LockfileWatcher {
  stop(): void;
}

async function readStamp(file: string): Promise<string | null> {
  const metadata = await statOrNull(file);
  return metadata === null ? null : `${metadata.size}:${metadata.mtimeMs}`;
}

export async function readLockfileState(file: string): Promise<LockfileState> {
  const [stamp, digest] = await Promise.all([readStamp(file), fileSha256OrNull(file)]);
  return { file, stamp, digest };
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
 * Poll `files` every `intervalMs` and invoke `onChange` once after content changes settle for
 * `settleMs` (default 2 000 ms) so an in-progress install does not trigger a premature restart.
 */
export async function watchLockfiles(
  files: readonly string[],
  onChange: (file: string) => void,
  options: LockfileWatchOptions = {},
): Promise<LockfileWatcher> {
  const now = options.now ?? (() => performance.now());
  const settleMs = options.settleMs ?? 2_000;
  const intervalMs = options.intervalMs ?? 1_000;
  let states = await Promise.all(files.map(readLockfileState));
  let pending: { readonly file: string; readonly since: number } | null = null;
  let checking = false;
  let stopped = false;

  const timer = setInterval(() => {
    if (checking || stopped) return;
    checking = true;
    void (async () => {
      try {
        const next = await Promise.all(states.map(checkLockfileChanged));
        if (stopped) return;
        states = next.map((entry) => entry.state);
        const moved = next.find((entry) => entry.changed);
        const at = now();
        if (moved) pending = { file: moved.state.file, since: at };
        if (pending && !moved && at - pending.since >= settleMs) {
          stopped = true;
          clearInterval(timer);
          onChange(pending.file);
        }
      } catch (error) {
        options.onError?.(error);
      } finally {
        checking = false;
      }
    })();
  }, intervalMs);
  timer.unref();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
