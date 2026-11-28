import { expect, test } from 'bun:test';
import { until, untilRead } from './fixtures/until.ts';

/*
 * The one polling loop of the tests. What it promises is that a fact which arrives is noticed
 * soon, that a fact which never arrives fails within its bound with a message that names it,
 * and that the value read is the one accepted. Each is shown with the case that would break it.
 */

test('a fact that arrives later is noticed, and the wait is not the full bound', async () => {
  let ready = false;
  // sleeps: delivers the fact later than the first poll, which is what the wait is for.
  setTimeout(() => {
    ready = true;
  }, 30);
  const started = performance.now();
  await until(() => ready, 5_000);
  expect(ready).toBe(true);
  /* The bound is the budget the assertion protects, not a ratio against another measurement. */
  expect(performance.now() - started).toBeLessThan(5_000);
});

test('a fact that never arrives fails within its bound and names the predicate', async () => {
  const state = { ready: false };
  const outcome = await until(() => state.ready, 50).then(
    () => null,
    (error: unknown) => error,
  );
  expect(outcome).toBeInstanceOf(Error);
  if (!(outcome instanceof Error)) throw new Error('until did not refuse');
  expect(outcome.message).toContain('Not reached within 50 ms');
  expect(outcome.message).toContain('state.ready');
});

test('a call site can name the fact instead of the predicate', async () => {
  const outcome = await until(() => false, 30, 'the fixture published its pid').then(
    () => null,
    (error: unknown) => error,
  );
  expect(outcome).toBeInstanceOf(Error);
  if (!(outcome instanceof Error)) throw new Error('until did not refuse');
  expect(outcome.message).toBe('Not reached within 30 ms: the fixture published its pid');
});

test('an asynchronous predicate is awaited and a thrown refusal ends the wait', async () => {
  let calls = 0;
  await until(async () => {
    calls += 1;
    return calls >= 3;
  }, 2_000);
  expect(calls).toBe(3);
  await expect(
    until(async () => {
      throw new Error('the process ended before it was ready');
    }, 2_000),
  ).rejects.toThrow('the process ended before it was ready');
});

test('the value read is the accepted one, and the last read is named when none is', async () => {
  const values = [1, 2, 5, 9];
  let index = 0;
  const accepted = await untilRead(
    () => values[index++] ?? 0,
    (value) => value > 4,
    2_000,
  );
  expect(accepted).toBe(5);
  await expect(
    untilRead(
      () => 1,
      (value) => value > 4,
      30,
      'a value above four',
    ),
  ).rejects.toThrow('Not reached within 30 ms: a value above four');
});

test('a reader that is not given a name names itself in the refusal', async () => {
  const holder = { value: 1 };
  await expect(
    untilRead(
      () => holder.value,
      (value) => value > 4,
      30,
    ),
  ).rejects.toThrow('holder.value');
});
