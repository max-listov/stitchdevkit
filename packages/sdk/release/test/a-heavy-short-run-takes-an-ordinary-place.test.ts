import { expect, test } from 'bun:test';
import { heavyShortRun } from '../src/node/known-run.ts';
import { createOutsideNames } from '../src/run/outside-queue-names.ts';
import type { NodeOutsideQueue } from '../src/run/outside-queue-node.ts';
import { askShortPlace } from '../src/run/short-place.ts';

/*
 * The place for short runs is one above what the machine was given. Builds of two minutes that kept two and a
 * half processors busy held it for half the day, as a third compiler beside the two runs in the ordinary places.
 */

test('a short run that keeps the processors busy takes no place above the limit', () => {
  const heavy = (
    processors: number | null,
    needs: string[] = [],
    shortPlaceCores = 1.5,
  ) => heavyShortRun({ processors, shortPlaceCores }, needs) !== null;
  expect(heavy(1.49)).toBe(false);
  expect(heavy(1.5)).toBe(true);
  expect(heavy(2.56)).toBe(true);
  /* A run that has a compiler for itself is a build from its second processor on. */
  expect(heavy(1.2, ['app-compiler'])).toBe(true);
  expect(heavy(1, ['app-compiler'])).toBe(false);
  /* Nothing measured says nothing, and 0 asks nothing. */
  expect(heavy(null, ['app-compiler'])).toBe(false);
  expect(heavy(8, ['app-compiler'], 0)).toBe(false);
});

test('it says so where it waits, though the place is free', () => {
  const free = { given: [], within: [], taken: 0 };
  const whyOrdinary = heavyShortRun({ processors: 2.56, shortPlaceCores: 1.5 }, []);
  expect(askShortPlace({ places: 1, whyOrdinary }, free)).toBe(
    'takes 2.6 processors, so it waits for an ordinary place, before the long runs',
  );
  expect(askShortPlace({ places: 1, whyOrdinary: null }, free)).toBeNull();
});

test('a run that waits for the load reads who makes it, measured once a minute', async () => {
  const clock = { ms: 0 };
  const windows: (number | undefined)[] = [];
  const entry = (command: string, cpuPercent: number) => ({
    ...{ project: 'app-alpha', directory: '/work/app', cgroup: null, memoryBytes: null },
    ...{ build: { pid: 4_101, command }, cpuPercent, processes: [] },
  });
  let found = [entry('swift build', 640), entry('bun test', 210)];
  const declared: NodeOutsideQueue = {
    status: 'declared',
    policy: { cpuPercent: 100, windowSeconds: 5 },
    measure: async ({ seconds } = {}) => {
      windows.push(seconds);
      return found;
    },
  };
  const names = createOutsideNames({
    profileFile: undefined,
    resolve: async () => declared,
    now: () => clock.ms,
  });
  const said = await names();
  expect(said).toBe(
    ' Outside the queue work now: app-alpha: "swift build" (PID 4101), 640% CPU; app-alpha: "bun test" (PID 4101), 210% CPU.',
  );
  found = [];
  clock.ms = 59_999;
  expect(await names()).toBe(said);
  clock.ms = 60_000;
  expect(await names()).toBe(' No heavy work was seen outside the queue.');
  expect(windows).toEqual([1, 1]);
  const failing = createOutsideNames({
    profileFile: undefined,
    resolve: () => Promise.reject(new Error('no table')),
  });
  expect(await failing()).toContain('could not be measured: Error: no table');
  const silent = createOutsideNames({
    profileFile: undefined,
    resolve: async () => ({ status: 'not-declared', missing: 'outside-queue' }),
  });
  expect(await silent()).toBe('');
});
