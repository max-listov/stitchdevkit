import { expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import {
  COMPILER_SLOT_COUNT,
  COMPILER_SLOT_COUNT_ENVIRONMENT,
  COMPILER_SLOT_LOG_ENVIRONMENT,
  COMPILER_SLOTS_ENVIRONMENT,
  summarizeCompilerSlotLog,
  watchCompilerPlaces,
  withCompilerSlot,
} from '../src/compiler-admission.ts';
import { buildOnceUnderHold, releaseHold, takeHold } from '../src/process-hold.ts';

/*
 * A whole gate run was killed at its memory limit with four compilers in it at once: each test that
 * compiles started its own. The run now names a directory of places and a compiler takes one.
 */

const tempRoot = temporaryRoots();

/** A compilation the test ends when it chooses, recording how many run at the same time. */
function compilations() {
  let running = 0;
  let most = 0;
  const finish: Array<() => void> = [];
  const compile = () =>
    new Promise<string>((resolve) => {
      running += 1;
      most = Math.max(most, running);
      finish.push(() => {
        running -= 1;
        resolve('compiled');
      });
    });
  return {
    compile,
    running: () => running,
    most: () => most,
    finishOne: () => finish.shift()?.(),
  };
}

test('no more compilers run at once than the run has places, and every one runs', async () => {
  const environment = {
    [COMPILER_SLOTS_ENVIRONMENT]: path.join(await tempRoot('compiler-slots-'), 'slots'),
  };
  const work = compilations();
  const runs = Array.from({ length: COMPILER_SLOT_COUNT + 2 }, () =>
    withCompilerSlot(work.compile, environment),
  );
  await until(() => work.running() === COMPILER_SLOT_COUNT, 5_000, 'the places filled');
  for (let index = 0; index < runs.length; index++) {
    const before = work.running();
    work.finishOne();
    /* A freed place goes to a waiting compiler; the last ones only finish. */
    if (index < runs.length - COMPILER_SLOT_COUNT)
      await until(
        () => work.running() === before,
        5_000,
        'a waiting compiler took the place',
      );
  }
  expect(await Promise.all(runs)).toEqual(Array(runs.length).fill('compiled'));
  expect(work.most()).toBe(COMPILER_SLOT_COUNT);
  expect(await readdir(environment[COMPILER_SLOTS_ENVIRONMENT])).toEqual([]);
});

test('a compilation that fails gives its place back', async () => {
  const environment = {
    [COMPILER_SLOTS_ENVIRONMENT]: path.join(
      await tempRoot('compiler-slots-fail-'),
      'slots',
    ),
  };
  await expect(
    withCompilerSlot(async () => {
      throw new Error('the compiler refused');
    }, environment),
  ).rejects.toThrow('the compiler refused');
  expect(await readdir(environment[COMPILER_SLOTS_ENVIRONMENT])).toEqual([]);
});

test('places held by processes that are gone are taken over, not waited out', async () => {
  const slots = path.join(await tempRoot('compiler-slots-orphan-'), 'slots');
  /* Above any pid the kernel hands out, so no process can hold it. */
  const gone = 2 ** 31 - 1;
  for (let index = 0; index < COMPILER_SLOT_COUNT; index++) {
    await mkdir(path.join(slots, `slot-${index}`), { recursive: true });
    await writeFile(path.join(slots, `slot-${index}/pid`), String(gone));
  }
  expect(
    await withCompilerSlot(async () => 'compiled', {
      [COMPILER_SLOTS_ENVIRONMENT]: slots,
    }),
  ).toBe('compiled');
});

test('a run that names no places starts its compiler at once', async () => {
  const work = compilations();
  const run = withCompilerSlot(work.compile, {});
  expect(work.running()).toBe(1);
  work.finishOne();
  expect(await run).toBe('compiled');
});

test('a run that names no places still runs no more compilers of one process at once', async () => {
  const work = compilations();
  const runs = Array.from({ length: COMPILER_SLOT_COUNT + 2 }, () =>
    withCompilerSlot(work.compile, {}),
  );
  await until(() => work.running() === COMPILER_SLOT_COUNT, 5_000, 'the places filled');
  for (let index = 0; index < runs.length; index++) {
    const before = work.running();
    work.finishOne();
    if (index < runs.length - COMPILER_SLOT_COUNT)
      await until(
        () => work.running() === before,
        5_000,
        'a waiting compiler took the place',
      );
  }
  expect(await Promise.all(runs)).toEqual(Array(runs.length).fill('compiled'));
  expect(work.most()).toBe(COMPILER_SLOT_COUNT);
  /* The places are back: as many compilers as there are places start at once again. */
  const again = compilations();
  const next = Array.from({ length: COMPILER_SLOT_COUNT }, () =>
    withCompilerSlot(again.compile, {}),
  );
  await until(
    () => again.running() === COMPILER_SLOT_COUNT,
    5_000,
    'every place was free',
  );
  for (let index = 0; index < next.length; index++) again.finishOne();
  await Promise.all(next);
});

test('slot log accounts for compiler wait and hold durations without leaving files in the slot directory', async () => {
  const root = await tempRoot('compiler-slot-log-');
  const slots = path.join(root, 'slots');
  const logFile = path.join(root, 'slot-log.jsonl');
  const environment = {
    [COMPILER_SLOTS_ENVIRONMENT]: slots,
    [COMPILER_SLOT_LOG_ENVIRONMENT]: logFile,
  };
  const work = compilations();
  const runs = Array.from({ length: COMPILER_SLOT_COUNT + 1 }, () =>
    withCompilerSlot(work.compile, environment),
  );
  await until(() => work.running() === COMPILER_SLOT_COUNT, 5_000, 'the places filled');
  // sleeps: lets the queued compiler accumulate measurable wait time before a slot opens.
  await Bun.sleep(120);
  for (let index = 0; index < runs.length; index++) {
    const before = work.running();
    work.finishOne();
    if (index < runs.length - COMPILER_SLOT_COUNT)
      await until(
        () => work.running() === before,
        5_000,
        'the queued compiler took the freed place',
      );
  }
  await Promise.all(runs);
  expect(await readdir(slots)).toEqual([]);
  const summary = await summarizeCompilerSlotLog(logFile);
  expect(summary).not.toBeNull();
  expect(summary?.calls).toBe(COMPILER_SLOT_COUNT + 1);
  expect(summary?.maxWaitSeconds).toBeGreaterThanOrEqual(0.1);
  expect(summary?.heldSeconds).toBeGreaterThan(0);
});

/*
 * The limit of a wait, at short numbers: `STILL_MS` stands for the 300 s a run's places may stand
 * still, and a compilation holds its place for `HOLD_MS`, so a queue of six behind one place waits
 * longer than the limit while the place keeps changing hands.
 */
const STILL_MS = 300;
const HOLD_MS = 120;

test('a queue of compilations longer than the limit is waited out while the place changes hands', async () => {
  const environment = {
    [COMPILER_SLOTS_ENVIRONMENT]: path.join(
      await tempRoot('compiler-slots-queue-'),
      'slots',
    ),
    [COMPILER_SLOT_COUNT_ENVIRONMENT]: '1',
  };
  const started = performance.now();
  const finished: number[] = [];
  const queue = Array.from({ length: 6 }, (_, index) =>
    withCompilerSlot(
      async () => {
        // sleeps: the time a compilation holds its place, the unit the queue is made of.
        await Bun.sleep(HOLD_MS);
        finished.push(performance.now() - started);
        return index;
      },
      environment,
      { stillLimitMs: STILL_MS },
    ),
  );
  expect((await Promise.all(queue)).sort()).toEqual([0, 1, 2, 3, 4, 5]);
  /* The last of the queue waited past the limit and was still let in. */
  expect(Math.max(...finished)).toBeGreaterThan(STILL_MS + HOLD_MS);
});

test('a place that never changes hands ends the wait with the holder named', async () => {
  const slots = path.join(await tempRoot('compiler-slots-still-'), 'slots');
  await mkdir(slots, { recursive: true });
  /* A live holder that never lets go: this process, holding the only place. */
  expect(await takeHold(path.join(slots, 'slot-0'))).toBe(true);
  await expect(
    withCompilerSlot(
      async () => 'compiled',
      { [COMPILER_SLOTS_ENVIRONMENT]: slots, [COMPILER_SLOT_COUNT_ENVIRONMENT]: '1' },
      { stillLimitMs: STILL_MS },
    ),
  ).rejects.toThrow(
    `compiler-slot-wait-expired: none of the 1 compiler places in ${slots} changed hands for more than 0.3 s (holders ${process.pid})`,
  );
});

test('work waiting behind a compiler of the run is bounded by the places, not by its own clock', async () => {
  const root = await tempRoot('compiler-hold-watch-');
  const environment = {
    [COMPILER_SLOTS_ENVIRONMENT]: path.join(root, 'slots'),
    [COMPILER_SLOT_COUNT_ENVIRONMENT]: '1',
  };
  expect(await watchCompilerPlaces({})()).toBeNull();
  const hold = path.join(root, 'key.hold');
  /* The holder compiles a queue longer than the limit; another process waits for its key. */
  expect(await takeHold(hold)).toBe(true);
  let published = false;
  const holder = (async () => {
    for (let index = 0; index < 6; index++)
      await withCompilerSlot(
        // sleeps: the time a compilation holds its place, the unit the queue is made of.
        () => Bun.sleep(HOLD_MS),
        environment,
        { stillLimitMs: STILL_MS },
      );
    published = true;
    await releaseHold(hold);
  })();
  const waiter = (stillForMs?: () => Promise<number | null>) =>
    buildOnceUnderHold({
      hold,
      reuse: async () => published,
      build: async () => {
        throw new Error('built a second time');
      },
      holdLimitMs: STILL_MS,
      ...(stillForMs ? { stillForMs } : {}),
      expired: (holder) => new Error(`hold-expired: ${holder}`),
    });
  /* Control: counted by its own clock, the wait is refused while the run still compiles. */
  await expect(waiter()).rejects.toThrow(`hold-expired: ${process.pid}`);
  expect(published).toBe(false);
  await waiter(watchCompilerPlaces(environment));
  expect(published).toBe(true);
  await holder;
});
