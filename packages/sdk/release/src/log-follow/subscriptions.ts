import { AppError } from 'stitchkit/server';
import { MAX_LOG_FOLLOWS_PER_CALLER, MAX_NODE_LOG_FOLLOWS } from './policy.ts';

export interface LogSubscriptions {
  /** Take a place for `caller` and follow in it; the place is given back when the reader leaves. */
  open<Frame>(input: {
    readonly caller: string;
    readonly signal: AbortSignal;
    readonly follow: (signal: AbortSignal) => AsyncIterable<Frame>;
  }): AsyncIterable<Frame>;
  /** Open subscriptions, by caller. */
  held(): Record<string, number>;
  close(): void;
}

/** The bound on log subscriptions of one service: by caller, and for the service as a whole. */
export function createLogSubscriptions(
  limits: { readonly perCaller: number; readonly total: number } = {
    perCaller: MAX_LOG_FOLLOWS_PER_CALLER,
    total: MAX_NODE_LOG_FOLLOWS,
  },
): LogSubscriptions {
  const open = new Map<string, number>();
  const closing = new AbortController();
  return {
    held: () => Object.fromEntries([...open].sort()),
    close: () => closing.abort(),
    open({ caller, signal, follow }) {
      signal.throwIfAborted();
      if (closing.signal.aborted)
        throw new AppError('LOG_FOLLOW_UNAVAILABLE', {
          message: 'Log subscriptions are closing',
          status: 503,
        });
      const held = open.get(caller) ?? 0;
      if (held >= limits.perCaller)
        throw new AppError('LOG_FOLLOW_CALLER_LIMIT', {
          message: `log-follow-caller-limit: ${caller} already follows ${held} logs here, which is the limit; close one first`,
          status: 429,
        });
      if ([...open.values()].reduce((sum, count) => sum + count, 0) >= limits.total)
        throw new AppError('LOG_FOLLOW_NODE_LIMIT', {
          message: 'Log subscription capacity of this node is full',
          status: 503,
        });
      open.set(caller, held + 1);
      const left = new AbortController();
      const scope = AbortSignal.any([signal, closing.signal, left.signal]);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        left.abort();
        const current = open.get(caller) ?? 0;
        if (current <= 1) open.delete(caller);
        else open.set(caller, current - 1);
      };
      scope.addEventListener('abort', release, { once: true });
      const frames = follow(scope)[Symbol.asyncIterator]();
      return {
        [Symbol.asyncIterator]: () => ({
          async next() {
            try {
              const step = await frames.next();
              if (step.done) release();
              return step;
            } catch (error) {
              release();
              throw error;
            }
          },
          async return() {
            /* Aborts a wait for the source, which a plain return of the iterator would wait behind. */
            release();
            await frames.return?.();
            return { done: true, value: undefined };
          },
        }),
      };
    },
  };
}
