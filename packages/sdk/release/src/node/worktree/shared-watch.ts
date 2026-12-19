import { isObservableWorktreePath } from './observer.ts';
import type { WorktreeCommand, WorktreeReadMemo } from './read.ts';
import { watchWorktree } from './watch.ts';

type WatchHandle = { close(): void };
/** A subscriber's hold on a shared watch, with what the watch remembers of the tree's last read. */
export type SharedWatchHandle = WatchHandle & { memo: WorktreeReadMemo };
type Subscriber = {
  event: (relative: string) => void;
  failed: (error: unknown) => void;
};
type SharedWatch = {
  subscribers: Set<Subscriber>;
  controller: AbortController;
  ready: Promise<WatchHandle>;
  linger: ReturnType<typeof setTimeout> | null;
  memo: WorktreeReadMemo;
};

export type SharedWorktreeWatches = {
  /** One watch of `root` for this subscriber, shared with every other subscriber of it. */
  acquire: (input: {
    root: string;
    witnesses?: readonly string[];
    event: (relative: string) => void;
    failed: (error: unknown) => void;
  }) => Promise<SharedWatchHandle>;
  /** Watched trees, subscribed or lingering — the count the linger keeps bounded. */
  open: () => number;
  /** Close every watch now, subscribed or lingering: the owner is going away. */
  close: () => void;
};

/**
 * Watch each worktree once, however many subscriptions read it, and keep the watch
 * for `lingerMs` after the last one closes.
 *
 * A subscription lives at most 30 s and its reader renews it, so a watch per
 * subscription walks the whole tree on every renewal: `git ls-files` and a
 * `git check-ignore` per level. Measured on a node whose panel held eight trees open,
 * that was twenty-two walks a minute and a third of a core spent with nothing
 * changing. A renewal inside the linger finds the watch it left and walks nothing;
 * its first frame still reads the tree, so the reader loses nothing at the seam.
 * The watch keeps itself current while nobody listens, because it rescans on its
 * own events, not on a subscriber's.
 */
export function createSharedWorktreeWatches(input: {
  git: (root: string, signal: AbortSignal) => WorktreeCommand;
  lingerMs: number;
  watch?: typeof watchWorktree;
}): SharedWorktreeWatches {
  const watches = new Map<string, SharedWatch>();
  const retire = (key: string, shared: SharedWatch) => {
    if (watches.get(key) === shared) watches.delete(key);
    if (shared.linger !== null) clearTimeout(shared.linger);
    shared.controller.abort();
    // tolerates: a watch that never opened has nothing to close; its subscribers already heard why.
    void shared.ready.then((handle) => handle.close()).catch(() => undefined);
  };
  const start = (key: string, root: string, witnesses?: readonly string[]) => {
    const subscribers = new Set<Subscriber>();
    const controller = new AbortController();
    let generation = 0;
    const memo: WorktreeReadMemo = { generation: () => generation, last: null };
    const ready = (input.watch ?? watchWorktree)({
      root,
      git: input.git(root, controller.signal),
      ...(witnesses ? { witnesses } : {}),
      signal: controller.signal,
      event: (relative) => {
        /*
         * Counted as the subscribers read it: inside `.git` only the index and HEAD. A neighbour's
         * `git status` takes `.git/index.lock` and drops it without writing the index; counted, it
         * walked eight trees at once every 25 s.
         */
        if (isObservableWorktreePath(relative)) generation += 1;
        for (const subscriber of [...subscribers]) subscriber.event(relative);
      },
      failed: (error) => {
        const current = watches.get(key);
        if (current) retire(key, current);
        for (const subscriber of [...subscribers]) subscriber.failed(error);
      },
    });
    const shared: SharedWatch = { subscribers, controller, ready, linger: null, memo };
    // tolerates: a watch that cannot open is refused to the subscriber awaiting it, below.
    ready.catch(() => retire(key, shared));
    watches.set(key, shared);
    return shared;
  };
  return {
    open: () => watches.size,
    close: () => {
      for (const [key, shared] of [...watches]) retire(key, shared);
    },
    acquire: async (request) => {
      const key = JSON.stringify([request.root, [...(request.witnesses ?? [])].sort()]);
      const shared = watches.get(key) ?? start(key, request.root, request.witnesses);
      if (shared.linger !== null) {
        clearTimeout(shared.linger);
        shared.linger = null;
      }
      const subscriber: Subscriber = { event: request.event, failed: request.failed };
      shared.subscribers.add(subscriber);
      try {
        await shared.ready;
      } catch (error) {
        shared.subscribers.delete(subscriber);
        throw error;
      }
      let closed = false;
      return {
        memo: shared.memo,
        close: () => {
          if (closed) return;
          closed = true;
          shared.subscribers.delete(subscriber);
          if (shared.subscribers.size > 0 || watches.get(key) !== shared) return;
          shared.linger = setTimeout(() => retire(key, shared), input.lingerMs);
          shared.linger.unref?.();
        },
      };
    },
  };
}
