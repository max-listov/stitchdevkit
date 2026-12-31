import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { machineOverload, machineState } from '../src/node/machine-overload.ts';
import { admissionWaitsOut } from '../src/node/run-line.ts';
import { admitRun, type RunAdmissionOutcome } from '../src/run/admission.ts';
import { enterRunQueue } from '../src/run/admission-queue.ts';
import {
  loadLooksFile,
  lookAtLoad,
  readRecentLoad,
  recentLoad,
  START_GAP_MS,
} from '../src/run/recent-load.ts';
import { NOTHING_EXPECTED } from '../src/run/run-expected.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/*
 * A delivery worked, two places were free, and three heavy runs waited. All three were let in within half a
 * second by one reading of the load, which was then 60 on eighteen processors and 299 two minutes later.
 */

const tempRoot = temporaryRoots();
const BEGAN = Date.parse('2026-01-01T00:00:00Z');
const CPUS = 18;
const LIMIT = 4;
async function identity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

function granted(outcome: RunAdmissionOutcome) {
  if (outcome.status !== 'admitted') throw new Error(JSON.stringify(outcome));
  return outcome;
}

/** The average of a minute as a kernel keeps it: renewed every five seconds. */
function machine(resting: number) {
  let load1 = resting;
  return {
    load1: () => load1,
    renew: (running: number) => {
      const kept = Math.exp(-5 / 60);
      load1 = load1 * kept + running * (1 - kept);
    },
  };
}

test('two readings of the average give what ran between them', () => {
  const kernel = machine(10);
  const look = (seconds: number) => ({ at: seconds * 1_000, load1: kernel.load1() });
  const looks = [look(0)];
  for (let seconds = 5; seconds <= 15; seconds += 5) {
    kernel.renew(200);
    if (seconds < 15) looks.push(look(seconds));
  }
  expect(kernel.load1()).toBeLessThan(55);
  expect(recentLoad(looks, look(15))).toBeCloseTo(200, 6);
  /* A look that is too near or too far says nothing. */
  expect(recentLoad(looks.slice(1), look(15))).toBeNull();
  expect(recentLoad(looks, look(75))).toBeNull();
  expect(recentLoad([], look(15))).toBeNull();
  /* A machine that has just fallen idle is not below nothing. */
  expect(recentLoad([{ at: 0, load1: 90 }], { at: 15_000, load1: 5 })).toBe(0);
});

test('the looks are kept for a minute, and a file nobody can read holds none', async () => {
  const stateRoot = await tempRoot('devkit-load-looks-');
  await mkdir(path.join(stateRoot, 'run-places'));
  const kept = async () =>
    JSON.parse(await readFile(loadLooksFile(stateRoot), 'utf8')).looks.map(
      ({ at }: { at: number }) => at / 1_000,
    );
  for (const seconds of [0, 1, 5, 9, 12, 20])
    await lookAtLoad(stateRoot, { at: seconds * 1_000, load1: 3 });
  expect(await kept()).toEqual([0, 5, 12, 20]);
  expect(await lookAtLoad(stateRoot, { at: 66_000, load1: 3 })).toBeCloseTo(3, 6);
  expect(await kept()).toEqual([12, 20, 66]);
  /* Whoever only reads the queue leaves no look behind. */
  expect(await readRecentLoad(stateRoot, { at: 75_000, load1: 3 })).toBeCloseTo(3, 6);
  expect(await kept()).toEqual([12, 20, 66]);
  await writeFile(loadLooksFile(stateRoot), '{ broken');
  expect(await lookAtLoad(stateRoot, { at: 67_000, load1: 3 })).toBeNull();
  expect(await kept()).toEqual([67]);
  /* A node whose queue has no folder yet has no looks, and that stops nobody. */
  await rm(path.join(stateRoot, 'run-places'), { recursive: true });
  expect(await lookAtLoad(stateRoot, { at: 68_000, load1: 3 })).toBeNull();
});

test('a machine that is filling up is over its limit before the average of the minute says so', async () => {
  const at = (load1: number, recent: number | null) =>
    machineState(
      { load: LIMIT, swap: 0 },
      { load: () => ({ load1, cpus: CPUS }), recent: async () => recent },
    );
  expect(await at(40, 71)).toBeNull();
  expect(await at(40, null)).toBeNull();
  expect(await at(40, 180)).toEqual({
    status: 'overloaded',
    detail:
      'the machine is overloaded: load average 40.0 and rising: 180 in the last seconds, and 72 is the most for its 18 processors (the setting load-limit)',
  });
  /* The minute still holds a machine whose last seconds were quiet. */
  expect((await at(80, 5))?.detail).toContain('load average 80.0, and 72');
});

/** A delivery that works, and `labels` that wait for three free places; each adds `weight` to what runs. */
async function line(labels: readonly string[], weight: number, spaced: boolean) {
  const stateRoot = await tempRoot('devkit-start-gap-');
  const clock = { seconds: 0 };
  const now = () => new Date(BEGAN + clock.seconds * 1_000);
  const probe = {
    stateRoot,
    now,
    probeOwner: probeWhere(() => true),
    readProcessIdentity: identity,
  };
  const kernel = machine(40);
  const machineBusy = async () =>
    (
      await machineState(
        { load: LIMIT, swap: 0 },
        {
          load: () => ({ load1: kernel.load1(), cpus: CPUS }),
          ...(spaced
            ? {
                recent: (load1: number) =>
                  lookAtLoad(stateRoot, { at: now().getTime(), load1 }),
              }
            : {}),
        },
      )
    )?.detail ?? null;
  const ask = (label: string, more: Partial<Parameters<typeof admitRun>[0]> = {}) =>
    admitRun({
      concurrentRuns: 4,
      label,
      ...probe,
      machineBusy,
      startGapMs: spaced ? START_GAP_MS : 0,
      ...more,
    });
  granted(await ask('delivery'));
  const waiting = [];
  for (const [index, label] of labels.entries()) {
    /* One after another, or the line of runs that came at once is in no known order. */
    clock.seconds = 50 + index;
    waiting.push({
      label,
      place: await enterRunQueue({
        label,
        pid: 9_000 + index,
        expected: NOTHING_EXPECTED,
        waitSeconds: 7_200,
        ...probe,
      }),
    });
  }
  const started: { label: string; after: number }[] = [];
  const reasons = new Set<string>();
  for (let after = 0; after <= 120; after += 1) {
    clock.seconds = 60 + after;
    if (after % 5 === 0) kernel.renew(40 + weight * started.length);
    for (const run of [...waiting]) {
      const outcome = await ask(run.label, { waitId: run.place.waitId });
      if (outcome.status === 'refused') {
        reasons.add(outcome.reason);
        continue;
      }
      await run.place.leave();
      waiting.splice(waiting.indexOf(run), 1);
      started.push({ label: run.label, after });
    }
  }
  return { started, reasons, ask, clock };
}

const HEAVY = ['virtual-mac', 'app-build', 'phone-screens'];

test('three heavy runs beside a delivery start one by one, and none once the last seconds are over the limit', async () => {
  /* The control: judged by the minute alone, all of them start in the same second. */
  const together = await line(HEAVY, 90, false);
  expect(together.started.map(({ after }) => after)).toEqual([0, 0, 0]);
  const spaced = await line(HEAVY, 90, true);
  /* The first adds 90 to the 40 there are: over 72 at the first look, so nobody follows it. */
  expect(spaced.started).toEqual([{ label: 'virtual-mac', after: 0 }]);
  expect([...spaced.reasons]).toContain('run-admission-start-gap');
  expect([...spaced.reasons]).toContain('run-admission-machine-busy');
});

test('runs that leave room follow each other by the gap', async () => {
  const { started } = await line(HEAVY, 5, true);
  expect(started).toEqual([
    { label: 'virtual-mac', after: 0 },
    { label: 'app-build', after: 15 },
    { label: 'phone-screens', after: 30 },
  ]);
});

test('the refusal names the run that started, and holds neither a short run nor one alone nor one out of turn', async () => {
  const { ask, clock } = await line([], 0, true);
  clock.seconds = 200;
  const build = granted(await ask('app-build'));
  clock.seconds = 204;
  const refused = await ask('suite');
  expect(refused).toMatchObject({
    reason: 'run-admission-start-gap',
    detail: expect.stringMatching(
      /"app-build" has just started.*starts beside it in 11 s/,
    ),
    waitsOn: { holders: [{ label: 'app-build' }] },
  });
  expect(admissionWaitsOut('run-admission-start-gap')).toBe(true);
  /* Whatever else holds it back is said first: it would not start when the gap is over. */
  const needsFree = { bytes: 2 ** 34, from: 'as asked', available: async () => 2 ** 30 };
  expect(await ask('suite', { needsFree })).toMatchObject({
    reason: 'run-admission-machine-busy',
  });
  const short = { places: 1, whyOrdinary: null };
  await granted(await ask('lint', { short })).release();
  expect(
    await ask('compile', { short: { places: 1, whyOrdinary: 'it is heavy' } }),
  ).toMatchObject({ reason: 'run-admission-start-gap' });
  const word = { words: 'now', source: 'message 1' };
  await granted(await ask('urgent', { outOfTurn: { word } })).release();
  /* A clock that was set back holds nobody. */
  clock.seconds = 190;
  await granted(await ask('suite')).release();
  /* A run that has ended took its load with it. */
  clock.seconds = 204;
  await build.release();
  granted(await ask('suite'));
});

test('a node that does not ask for the load has no gap', async () => {
  const policyDirectory = await tempRoot('devkit-start-gap-settings-');
  const gap = () =>
    machineOverload({ policyDirectory, stateRoot: policyDirectory }).limits;
  expect(gap().startGapMs).toBe(START_GAP_MS);
  await writeNodeSettings(policyDirectory, { 'load-limit': 0 });
  expect(gap().startGapMs).toBe(0);
  expect(await gap().machineBusy()).toBeNull();
});
