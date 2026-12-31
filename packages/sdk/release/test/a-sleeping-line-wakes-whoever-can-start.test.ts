import { describe, expect, test } from 'bun:test';
import { cp } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { admitRun, type RunAdmissionOutcome } from '../src/run/admission.ts';
import { enterRunQueue } from '../src/run/admission-queue.ts';
import { untilPlacesChange } from '../src/run/admission-registry.ts';
import { NOTHING_EXPECTED, readRunExpected } from '../src/run/run-expected.ts';
import { layToRest, readRunRest } from '../src/run/run-rest.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/*
 * Thirty waiting runs held 1.8 GB to ask every five seconds for a place only the first could get. All but those
 * whose turn is near sleep now, and a run nobody wakes would leave a free place empty.
 */

const tempRoot = temporaryRoots();
const BEGAN = Date.parse('2026-01-01T00:00:00Z');
const GIB = 1_024 ** 3;

async function identity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

type Asked = Partial<Parameters<typeof admitRun>[0]>;
type Waited = Partial<Parameters<typeof enterRunQueue>[0]>;
type Granted = Extract<RunAdmissionOutcome, { status: 'admitted' }>;

const LIGHT = { ...NOTHING_EXPECTED, resourcePlace: true };
const SHORT = { ...NOTHING_EXPECTED, short: true, usualMs: 1_000 };

async function machine(concurrentRuns: number) {
  const stateRoot = await tempRoot('devkit-run-rest-');
  const state = { seconds: 0, free: 25 };
  const now = () => new Date(BEGAN + state.seconds * 1_000);
  const probe = { probeOwner: probeWhere(() => true), readProcessIdentity: identity };
  let pid = 9_000;
  const ask = (label: string, needs: number, options: Asked = {}) =>
    admitRun({
      stateRoot,
      concurrentRuns,
      label,
      needsFree: {
        bytes: needs * GIB,
        from: 'what the test says',
        available: async () => state.free * GIB,
      },
      now,
      ...probe,
      ...options,
    });
  return {
    stateRoot,
    state,
    now,
    ask,
    wait: async (label: string, needs = 1, given: Waited & Asked = {}) => {
      const options = { ...given };
      pid += 1;
      const { waitId, leave } = await enterRunQueue({
        ...{ stateRoot, label, pid, waitSeconds: 7_200, expected: NOTHING_EXPECTED },
        ...probe,
        now: () => new Date(BEGAN + state.seconds * 1_000 + pid - 9_000),
        ...options,
      });
      return {
        label,
        waitId,
        leave,
        ask: (more: Asked = {}) => ask(label, needs, { waitId, ...options, ...more }),
        /** A run of a resource is light by its history now, or no longer is. */
        judgeAnew: () => {
          if (options.needs === undefined) return false;
          options.expected = options.expected?.resourcePlace ? NOTHING_EXPECTED : LIGHT;
          return true;
        },
        sleeps: () => layToRest(stateRoot, { waitId, now: now() }),
      };
    },
  };
}

const next = async (stateRoot: string) => (await readRunRest(stateRoot))?.next;

describe('a line in which runs sleep', () => {
  test('is asked again as soon as a place changes', async () => {
    const { stateRoot, ask } = await machine(1);
    const works = await ask('works', 1);
    if (works.status !== 'admitted') throw new Error(works.detail);
    /* The pause is longer than the test may take: only the place that is given back ends it. */
    const pause = untilPlacesChange(stateRoot, 600_000);
    // sleeps: one look at the places, so that the change is after it.
    await Bun.sleep(300);
    await works.release();
    await pause;
  });

  test('lets a run sleep when another one asks, and never the one whose turn it is', async () => {
    const { stateRoot, ask, wait } = await machine(1);
    await ask('works', 1);
    const first = await wait('first');
    const second = await wait('second');
    const third = await wait('third');
    await second.ask();
    /* Nobody else has asked, so nobody else would wake it. */
    expect(await second.sleeps()).toBe(false);
    await first.ask();
    expect(await first.sleeps()).toBe(false);
    expect(await second.sleeps()).toBe(true);
    await third.ask();
    expect(await third.sleeps()).toBe(true);
    expect(await next(stateRoot)).toEqual([first.waitId]);
    /* The one that starts names the next one itself. */
    await first.leave();
    expect(await next(stateRoot)).toEqual([second.waitId]);
    expect(await readRunRest(stateRoot)).toMatchObject({
      order: [second.waitId, third.waitId],
      asleep: [{ waitId: second.waitId }, { waitId: third.waitId }],
    });
  });

  test('says what a sleeper waits for, the resource it needs before the place', async () => {
    const { stateRoot, ask, wait } = await machine(2);
    await ask('phone build', 1, { needs: ['phone'] });
    await ask('works', 1);
    const first = await wait('first');
    const phone = await wait('phone check', 1, { needs: ['phone'] });
    await phone.ask();
    await first.ask();
    await phone.sleeps();
    await first.ask();
    const rest = await readRunRest(stateRoot);
    expect(rest?.waitsOn.all.holders?.map(({ label }) => label).sort()).toEqual([
      'phone build',
      'works',
    ]);
    expect(rest?.waitsOn.of[phone.waitId]).toMatchObject({
      resource: 'phone',
      holders: [{ label: 'phone build' }],
    });
  });

  test('a run that other runs made light while it slept takes the free resource, or the one before it does', async () => {
    const { stateRoot, state, ask, wait } = await machine(2);
    const needs = ['screen'];
    const holder = await ask('screen check', 1, { needs, expected: LIGHT });
    /* It joined as a long run, and has waited the half hour after which a light one no longer passes it. */
    const long = await wait('was long', 1, { needs });
    state.seconds = 1_500;
    const light = await wait('light', 1, { needs, expected: LIGHT });
    state.seconds = 1_900;
    await long.ask();
    await light.ask();
    expect(await light.sleeps()).toBe(true);
    if (holder.status !== 'admitted') throw new Error(holder.detail);
    await holder.release();
    /* Runs of its command have finished since, and by them it is light. */
    const asked = await long.ask({ expected: LIGHT });
    const named = await next(stateRoot);
    const started =
      asked.status === 'admitted' ||
      (named?.includes(light.waitId) === true &&
        (await light.ask()).status === 'admitted');
    expect({ started, next: named }).toMatchObject({ started: true });
    expect((await readRunExpected(stateRoot, long.waitId))?.resourcePlace).toBe(true);
  });

  test('a run that stopped asking wakes nobody, so the last one that asks stays awake', async () => {
    const { state, ask, wait } = await machine(1);
    await ask('works', 1);
    const first = await wait('first');
    const second = await wait('second');
    await first.ask();
    state.seconds = 60;
    await second.ask();
    expect(await second.sleeps()).toBe(false);
  });

  test('leaves no place free that a run of the line could have', async () => {
    /* The same scenes every time: a linear congruential generator from a fixed seed. */
    let slept = 0;
    let started = 0;
    let judged = 0;
    const play = async (scene: number) => {
      let seed = 20_261_230 + scene * 7_919;
      const below = (limit: number) => {
        seed = (seed * 48_271) % 2_147_483_647;
        return seed % limit;
      };
      const node = await machine(1 + below(2));
      const works: Granted[] = [];
      const kinds = [
        () => ({}),
        () => ({ expected: SHORT, short: { places: 1, whyOrdinary: null } }),
        () => ({ expected: SHORT, short: { places: 1, whyOrdinary: 'takes much' } }),
        () => ({ expected: LIGHT, needs: [below(2) === 0 ? 'screen' : 'phone'] }),
        () => ({ needs: ['phone'] }),
      ];
      const kind = () => (kinds[below(kinds.length)] ?? kinds[0])?.() ?? {};
      for (let at = below(4); at > 0; at -= 1) {
        const outcome = await node.ask(`works ${at}`, 1, kind());
        if (outcome.status === 'admitted') works.push(outcome);
      }
      let line: Awaited<ReturnType<typeof node.wait>>[] = [];
      for (let at = 0; at < 6; at += 1)
        line.push(await node.wait(`waits ${at}`, 1 + below(50), kind()));
      const awake = new Set(line);
      /** Everyone awake asks, until twice nobody started and nobody more was woken: an ask may tell the next one why it is passed. */
      const settle = async () => {
        for (let quiet = 0; quiet < 2; quiet += 1) {
          for (const run of [...awake]) {
            const outcome = await run.ask();
            if (outcome.status !== 'admitted') continue;
            works.push(outcome);
            await run.leave();
            awake.delete(run);
            line = line.filter((other) => other !== run);
            quiet = -1;
            started += 1;
          }
          const named = (await next(node.stateRoot)) ?? [];
          for (const run of line) {
            if (awake.has(run) || !named.includes(run.waitId)) continue;
            awake.add(run);
            /* Runs of its command finished while it slept, and what they say of it may have changed. */
            if (run.judgeAnew()) judged += 1;
            quiet = -1;
          }
        }
      };
      await settle();
      for (let change = 0; change < 4 && line.length > 0; change += 1) {
        for (const run of [...line].reverse())
          if (awake.has(run) && (await run.sleeps())) awake.delete(run);
        slept += line.length - awake.size;
        expect(awake.size).toBeGreaterThan(0);
        if (below(3) > 0) await works.splice(below(works.length || 1), 1)[0]?.release();
        node.state.free = 1 + below(60);
        node.state.seconds += below(2) * 1_900;
        await settle();
        const missed: string[] = [];
        for (const run of line) {
          const copy = path.join(await tempRoot('devkit-run-rest-copy-'), 'state');
          await cp(node.stateRoot, copy, { recursive: true });
          if ((await run.ask({ stateRoot: copy })).status === 'admitted')
            missed.push(run.label);
        }
        expect({ scene, change, missed }).toEqual({ scene, change, missed: [] });
      }
    };
    /* In the last one a run that woke as a light one held the resource free, while the line had it as a long one. */
    const scenes = [...Array.from({ length: 40 }, (_, scene) => scene), 111];
    await Promise.all(scenes.map(play));
    /* The scenes are worth something: runs slept, and runs of the line started. */
    expect(slept).toBeGreaterThan(200);
    expect(started).toBeGreaterThan(100);
    expect(judged).toBeGreaterThan(10);
  });
});
