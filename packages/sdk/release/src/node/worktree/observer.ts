import path from 'node:path';
import { z } from 'zod';
import { sleepAbortable } from '../../../../src/abortable-sleep.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import {
  readWorktreeSummary,
  type WorktreeCommand,
  type WorktreeReadMemo,
  WorktreeSummarySchema,
} from './read.ts';
import { watchWorktree, worktreeWatchFailure } from './watch.ts';

/**
 * How many changed paths one frame carries, and what happens past that.
 *
 * The cap is not a display limit: a reader that counts or classifies the paths it
 * is given is reading a sample the moment the list is cut, so the frame says it
 * was cut and how many were seen. A consumer that only wants to know *that*
 * something changed never looks; one that wants the paths knows when to stop
 * trusting the list.
 */
export const MAX_WORKTREE_FRAME_PATHS = 256;
/** How long the observer gathers filesystem events before it answers. */
const WORKTREE_SETTLE_MS = 120;

export const WorktreeFrameSchema = z.strictObject({
  schema: z.literal('node-worktree-frame/v1'),
  /** Per-subscription and monotonic, so a reader can see a gap rather than infer one. */
  seq: z.number().int().positive(),
  /**
   * Why this frame exists: the first one states the tree, the rest state a
   * change. A reader that cannot tell them apart has to treat every frame as a
   * possible resynchronisation.
   */
  reason: z.enum(['opened', 'changed']),
  observedAt: UtcInstantSchema,
  changedPaths: z.array(z.string().min(1).max(1_024)),
  changedPathsSeen: z.number().int().nonnegative(),
  changedPathsTruncated: z.boolean(),
  summary: WorktreeSummarySchema,
});
export type WorktreeFrame = z.infer<typeof WorktreeFrameSchema>;

/**
 * Which filesystem events are worth a frame.
 *
 * Everything inside `.git` is noise except the two files that say what git will
 * answer: the index, and where HEAD points. The exclusion is one of two covers
 * over one loop — reading a tree whose index is stale makes git write inside the
 * tree being watched, and the observer would report a change caused by its own
 * reading, forever. The other cover is `GIT_OPTIONAL_LOCKS=0` in the runner; by
 * measurement either alone is enough and removing both makes a still tree report
 * change in 54 ms.
 */
export function isObservableWorktreePath(relative: string): boolean {
  const parts = relative.split(path.sep);
  const index = parts.indexOf('.git');
  if (index === -1) return true;
  const inside = parts.slice(index + 1);
  if (inside.length !== 1) return false;
  return inside[0] === 'index' || inside[0] === 'HEAD';
}

export type WorktreeObservation = {
  frames: AsyncIterable<WorktreeFrame>;
  close: () => void;
};

/** A watch of the tree, and what it remembers of the tree's last read when it is shared. */
type WatchedTree = { close(): void | Promise<void>; memo?: WorktreeReadMemo };

/**
 * Watch one worktree and yield a frame when it changes.
 *
 * A frame is produced on the event rather than on a schedule, which is the whole
 * point: the consumer replaced a five-second poll per open tree — an `ssh`
 * process, a handshake and a walk of every file — with a subscription, and a
 * schedule on this side would have moved the poll rather than removed it.
 *
 * The first frame is unconditional and says `opened`. A subscriber with no
 * current state would otherwise wait for the next edit to learn anything, and on
 * a quiet tree that is forever.
 */
export function observeWorktree(input: {
  root: string;
  witnesses?: readonly string[];
  git: WorktreeCommand;
  lifetimeMs?: number;
  settleMs?: number;
  now?: () => Date;
  onClose?: () => void;
  /** Injected so a test drives real timing without sleeping through it. */
  watchFactory?: (
    root: string,
    onEvent: (relative: string) => void,
    onError: (error: unknown) => void,
  ) => WatchedTree | Promise<WatchedTree>;
}): WorktreeObservation {
  const settleMs = input.settleMs ?? WORKTREE_SETTLE_MS;
  const now = input.now ?? (() => new Date());
  let pending = new Set<string>();
  let seen = 0;
  let notify: (() => void) | null = null;
  let closed = false;
  const wake = () => {
    const resume = notify;
    notify = null;
    resume?.();
  };
  const record = (relative: string) => {
    if (!isObservableWorktreePath(relative)) return;
    seen += 1;
    if (pending.size < MAX_WORKTREE_FRAME_PATHS) pending.add(relative);
    wake();
  };
  const controller = new AbortController();
  let watcher: WatchedTree | undefined;
  let failure: Error | undefined;
  let expiry: ReturnType<typeof setTimeout> | null = null;
  const close = () => {
    if (closed) return;
    closed = true;
    if (expiry !== null) clearTimeout(expiry);
    controller.abort();
    watcher?.close();
    wake();
    input.onClose?.();
  };
  const fail = (error: unknown) => {
    if (closed) return;
    failure = worktreeWatchFailure(error);
    close();
  };
  const ready = Promise.resolve()
    .then(async () => {
      if (closed) return;
      watcher = input.watchFactory
        ? await input.watchFactory(input.root, record, fail)
        : await watchWorktree({
            root: input.root,
            git: input.git,
            witnesses: input.witnesses,
            signal: controller.signal,
            event: record,
            failed: fail,
          });
      if (closed) watcher.close();
    })
    .catch(fail);
  /*
   * The lifetime has to be able to end a *quiet* subscription, and the first
   * version of this could not: the deadline was consulted only after an event
   * arrived, so a tree where nothing happened held the feed open until the
   * transport cut it — the declared lifetime was aspirational and the end-to-end
   * case hung for thirty seconds proving it. A timer that wakes the loop is what
   * makes the declaration true.
   */
  expiry =
    input.lifetimeMs === undefined
      ? null
      : setTimeout(() => close(), Math.max(1, input.lifetimeMs));
  async function* frames(): AsyncGenerator<WorktreeFrame> {
    try {
      await ready;
      if (failure) throw failure;
      let seq = 0;
      let reason: 'opened' | 'changed' = 'opened';
      while (!closed) {
        const changed = [...pending].sort();
        const changedSeen = seen;
        pending = new Set();
        seen = 0;
        seq += 1;
        const summary = await readWorktreeSummary({
          root: input.root,
          ...(input.witnesses ? { witnesses: input.witnesses } : {}),
          git: input.git,
          ...(watcher?.memo ? { memo: watcher.memo } : {}),
        });
        if (failure) throw failure;
        if (closed) break;
        yield WorktreeFrameSchema.parse({
          schema: 'node-worktree-frame/v1',
          seq,
          reason,
          observedAt: now().toISOString(),
          changedPaths: changed,
          changedPathsSeen: changedSeen,
          changedPathsTruncated: changedSeen > changed.length,
          summary,
        });
        reason = 'changed';
        if (closed) break;
        /*
         * Wait for an event, then let the burst finish. An editor writing one file
         * produces several events and a `git checkout` produces thousands; a frame
         * per event would answer faster and say less, and the settle window is what
         * turns a burst into one truthful answer.
         */
        await new Promise<void>((resolve) => {
          notify = resolve;
          if (pending.size > 0 || closed) wake();
        });
        if (closed) break;
        if (settleMs > 0) {
          // tolerates: closing the observation aborts the burst settle sleep immediately.
          await sleepAbortable(settleMs, controller.signal).catch(() => undefined);
        }
      }
      if (failure) throw failure;
    } finally {
      close();
    }
  }
  return { frames: frames(), close };
}
