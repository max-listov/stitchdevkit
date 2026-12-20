import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { AppError } from 'stitchkit/server';
import { orNullWhenAbsentSync } from '../../../../src/fs-presence.ts';
import {
  MAX_NODE_WORKTREE_OBSERVATIONS,
  MAX_WORKTREE_OBSERVATIONS_PER_CALLER,
  WORKTREE_WATCH_LINGER_MS,
} from '../observation/policy.ts';
import {
  observeWorktree,
  type WorktreeFrame,
  type WorktreeObservation,
} from './observer.ts';
import type { WorktreeCommand } from './read.ts';
import {
  createSharedWorktreeWatches,
  type SharedWorktreeWatches,
} from './shared-watch.ts';

/**
 * Resolve a requested worktree root against what the node declared, or refuse by
 * name.
 *
 * Symlinks are resolved first, because a declared root is a promise about a place
 * on the disk and a link is a way to point at another one — a subscriber could
 * otherwise ask for a path inside a declared root that resolves anywhere at all.
 * Comparison is by path segment rather than by string prefix: `/srv/work-secret`
 * starts with `/srv/work` and is not inside it.
 */
export async function resolveObservableWorktree(input: {
  requested: string;
  declared: readonly string[];
}): Promise<string> {
  if (input.declared.length === 0)
    throw new Error(
      'worktree-observation-undeclared: this node profile declares no observable worktree root, ' +
        'so it observes none. Declare observableWorktreeRoots in the node profile.',
    );
  const resolved = orNullWhenAbsentSync(() => realpathSync(input.requested));
  if (resolved === null)
    throw new Error(`worktree-observation-absent: ${input.requested}`);
  const inside = (root: string): boolean => {
    const declaredRoot = orNullWhenAbsentSync(() => realpathSync(root));
    if (declaredRoot === null) return false;
    const relative = path.relative(declaredRoot, resolved);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  };
  if (!input.declared.some(inside))
    throw new Error(
      `worktree-observation-outside-declared-roots: ${input.requested} resolves to ${resolved}, ` +
        'which is not inside any root this node declares observable.',
    );
  const git = orNullWhenAbsentSync(() => statSync(path.join(resolved, '.git')));
  if (!git)
    throw new Error(`worktree-observation-not-a-worktree: ${resolved} has no .git`);
  return resolved;
}

export type WorktreeObservationService = {
  observe: (input: {
    caller: string;
    root: string;
    witnesses?: readonly string[];
    signal: AbortSignal;
  }) => Promise<AsyncIterable<WorktreeFrame>>;
  /** Open subscriptions, by caller — the metric the bound is made of. */
  open: () => Record<string, number>;
  /** Watched trees, subscribed or lingering after their last subscription. */
  watched: () => number;
  /** Close every active subscription and lingering tree watch on shutdown. */
  close: () => Promise<void>;
};

export function createWorktreeObservationService(input: {
  declaredRoots: () => Promise<readonly string[]>;
  git: (root: string, signal?: AbortSignal) => WorktreeCommand;
  lifetimeMs?: number;
  settleMs?: number;
  now?: () => Date;
  observe?: typeof observeWorktree;
  /** How long a tree stays watched after its last subscription; renewals inside it walk nothing. */
  watchLingerMs?: number;
  watches?: SharedWorktreeWatches;
}): WorktreeObservationService {
  const open = new Map<string, number>();
  const activeObservations = new Set<WorktreeObservation>();
  let total = 0;
  let closed = false;
  const watches =
    input.watches ??
    createSharedWorktreeWatches({
      git: (root, signal) => input.git(root, signal),
      lingerMs: input.watchLingerMs ?? WORKTREE_WATCH_LINGER_MS,
    });
  return {
    open: () => Object.fromEntries([...open].sort()),
    watched: () => watches.open(),
    close: async () => {
      closed = true;
      for (const observation of [...activeObservations]) observation.close();
      await watches.close();
    },
    observe: async (request) => {
      request.signal.throwIfAborted();
      if (closed)
        throw new AppError('WORKTREE_WATCH_UNAVAILABLE', {
          message: 'Worktree observation is closing',
          status: 503,
        });
      const held = open.get(request.caller) ?? 0;
      if (held >= MAX_WORKTREE_OBSERVATIONS_PER_CALLER)
        throw new AppError('WORKTREE_CALLER_LIMIT', {
          message:
            `worktree-observation-caller-limit: ${request.caller} already holds ${held} ` +
            'subscriptions on this node, which is the limit. Close one before opening another.',
          status: 429,
        });
      if (total >= MAX_NODE_WORKTREE_OBSERVATIONS)
        throw new AppError('WORKTREE_NODE_LIMIT', {
          message: 'Worktree subscription capacity is full',
          status: 503,
        });
      // Reserve synchronously, before resolving any paths: concurrent opens count too.
      open.set(request.caller, held + 1);
      total += 1;
      let observation: WorktreeObservation | undefined;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        request.signal.removeEventListener('abort', release);
        if (observation) activeObservations.delete(observation);
        observation?.close();
        total -= 1;
        const current = open.get(request.caller) ?? 0;
        if (current <= 1) open.delete(request.caller);
        else open.set(request.caller, current - 1);
      };
      request.signal.addEventListener('abort', release, { once: true });
      try {
        const root = await resolveObservableWorktree({
          requested: request.root,
          declared: await input.declaredRoots(),
        });
        request.signal.throwIfAborted();
        if (closed)
          throw new AppError('WORKTREE_WATCH_UNAVAILABLE', {
            message: 'Worktree observation is closing',
            status: 503,
          });
        const started = (input.observe ?? observeWorktree)({
          root,
          ...(request.witnesses ? { witnesses: request.witnesses } : {}),
          git: input.git(root, request.signal),
          ...(input.lifetimeMs === undefined ? {} : { lifetimeMs: input.lifetimeMs }),
          ...(input.settleMs === undefined ? {} : { settleMs: input.settleMs }),
          ...(input.now ? { now: input.now } : {}),
          watchFactory: (watchedRoot, event, failed) =>
            watches.acquire({
              root: watchedRoot,
              ...(request.witnesses ? { witnesses: request.witnesses } : {}),
              event,
              failed,
            }),
          onClose: release,
        });
        observation = started;
        if (released || closed) started.close();
        else activeObservations.add(started);
        async function* frames(): AsyncGenerator<WorktreeFrame> {
          try {
            for await (const frame of started.frames) {
              if (request.signal.aborted) break;
              yield frame;
            }
          } finally {
            release();
          }
        }
        const iterator = frames();
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => iterator.next(),
            return: async () => {
              release();
              return iterator.return(undefined);
            },
            throw: async (error: unknown) => {
              release();
              return iterator.throw(error);
            },
          }),
        };
      } catch (error) {
        release();
        throw error;
      }
    },
  };
}
