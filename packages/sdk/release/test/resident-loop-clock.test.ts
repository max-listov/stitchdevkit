import { expect, test } from 'bun:test';
import { until } from '../../../../test/fixtures/until.ts';
import { LOOP_TICK_MS, startLoopClock } from '../src/node/resident/loop-clock.ts';

/** Holds the main loop, the way a synchronous stall does. */
function block(ms: number) {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    /* busy */
  }
}

test('a signal noticed right after a stall can have arrived when the stall began', async () => {
  const clock = startLoopClock({ stallMs: 60_000 });
  try {
    // sleeps: the loop clock is the subject: its ticks are measured against real time.
    await Bun.sleep(2 * LOOP_TICK_MS);
    const stallStart = performance.now();
    block(5 * LOOP_TICK_MS);
    // sleeps: the loop clock is the subject: its ticks are measured against real time.
    await Bun.sleep(LOOP_TICK_MS / 2);
    const floor = clock.signalFloor();
    // The floor is the tick before the stall, never the tick that ended it (five ticks later);
    // how long before depends on how late a loaded machine ran that tick.
    expect(floor).toBeGreaterThanOrEqual(stallStart - 5 * LOOP_TICK_MS);
    expect(floor).toBeLessThan(stallStart + LOOP_TICK_MS);
  } finally {
    clock.stop();
  }
});

test('once the loop has run normally again the floor is the last tick', async () => {
  const clock = startLoopClock({ stallMs: 60_000 });
  try {
    block(5 * LOOP_TICK_MS);
    // The stall is answered with its start for a moment; on a loaded machine a late tick after
    // it is a stall of its own. What is owed is that the floor comes back to the last tick once
    // the ticks run on time, so the test waits for that and does not guess when it happens.
    await until(() => performance.now() - clock.signalFloor() < 2 * LOOP_TICK_MS);
  } finally {
    clock.stop();
  }
});

test('a stopped clock stops ticking', async () => {
  const clock = startLoopClock({ stallMs: 60_000 });
  clock.stop();
  const frozen = clock.signalFloor();
  // sleeps: the loop clock is the subject: its ticks are measured against real time.
  await Bun.sleep(3 * LOOP_TICK_MS);
  expect(clock.signalFloor()).toBe(frozen);
});
