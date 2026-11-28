import { writeSync } from 'node:fs';

/*
 * How late the event loop is, from the loop itself.
 *
 * A signal reaches JavaScript only when the main loop is free: measured with Bun
 * 1.4.2, a SIGTERM sent while the main thread was busy for five seconds reached
 * neither a main-thread handler nor a Worker's until the five seconds were over.
 * Nothing in this process can therefore say when the signal arrived. What it can
 * say is when the loop last ran: the signal cannot have waited longer than the
 * time since that tick. The stop watchdog counts from it, and a loop that went
 * quiet for longer than a second is written down when it recovers, because a stall is
 * what makes every bound in this process late — the stop bound included. A process
 * killed during a stall cannot emit this line.
 */
export const LOOP_TICK_MS = 100;
const LOOP_STALL_MS = 1_000;

export function startLoopClock(input: { stallMs?: number } = {}) {
  const stallMs = input.stallMs ?? LOOP_STALL_MS;
  let last = performance.now();
  /* The most recent gap between two ticks longer than a tick should allow. */
  let gap = { from: last, to: last };
  const timer = setInterval(() => {
    const now = performance.now();
    const late = now - last - LOOP_TICK_MS;
    if (late >= LOOP_TICK_MS) gap = { from: last, to: now };
    last = now;
    if (late < stallMs) return;
    // Synchronous, like the watchdog: a stall is often followed by a kill.
    writeSync(
      1,
      `${JSON.stringify({
        schema: 'resident-node-read-lifecycle/v1',
        event: 'loop-stalled',
        pid: process.pid,
        stalledMs: Math.round(late),
        at: new Date().toISOString(),
      })}\n`,
    );
  }, LOOP_TICK_MS);
  timer.unref();
  return {
    /**
     * The earliest a signal noticed now can have arrived, on the
     * `performance.now()` clock. Normally the last tick. When the loop has just
     * come out of a stall, the tick that ended it may have run before the signal
     * handler — with Bun 1.4.2 it did in every run measured after a four-second
     * stall — so the stall's start is the answer instead.
     */
    signalFloor: () => (performance.now() - gap.to <= 2 * LOOP_TICK_MS ? gap.from : last),
    stop: () => clearInterval(timer),
  };
}
