import type { EscapeClock } from '../../src/apps/terminal-keys.ts';

/** A clock the test advances by hand: a callback runs only when the test moves time past it. */
export function manualEscapeClock(): EscapeClock & {
  advance(ms: number): void;
  readonly scheduled: number;
} {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { due: number; callback: () => void }>();
  return {
    schedule(callback, delayMs) {
      const id = next++;
      timers.set(id, { due: now + delayMs, callback });
      return () => {
        timers.delete(id);
      };
    },
    advance(ms) {
      now += ms;
      const due = [...timers].filter(([, timer]) => timer.due <= now);
      for (const [id, timer] of due.sort((a, b) => a[1].due - b[1].due)) {
        timers.delete(id);
        timer.callback();
      }
    },
    get scheduled() {
      return timers.size;
    },
  };
}
