import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { renderNodeQueue, runNodeRunQueueCli } from '../src/node/run-queue-cli.ts';
import { admitRun, type RunAdmissionOutcome } from '../src/run/admission.ts';
import { enterRunQueue, readRunWaiters } from '../src/run/admission-queue.ts';
import { runQueueFile } from '../src/run/admission-registry.ts';
import {
  endDelivery,
  namedDeliveries,
  openDelivery,
  startDelivery,
} from '../src/run/delivery-store.ts';
import { readNodeQueue } from '../src/run/node-queue.ts';
import { NOTHING_EXPECTED } from '../src/run/run-expected.ts';
import { raiseRuns } from '../src/run/run-raise-command.ts';
import { stageRunQueue, writeNodeSettings } from './fixtures/node-settings.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/*
 * A delivery stood in line for a quarter of an hour behind tests nobody waited for. Opened with `--first`, its
 * runs go before those of others; the others wait for a known time at most, and the right ends with the
 * delivery.
 */

const tempRoot = temporaryRoots();
const BEGAN = Date.parse('2026-01-01T00:00:00Z');
const MINUTE = 60_000;
const NAME = { project: 'product', product: 'app' };

async function identity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

type Admitted = Extract<RunAdmissionOutcome, { status: 'admitted' }>;

/** A node of the test's own clock, with one place unless it says more. */
async function node(places = 1) {
  const nodeRoot = await tempRoot('devkit-delivery-first-');
  const stateRoot = await stageRunQueue(nodeRoot, places);
  const { profileFile } = hostAppsPlatformPaths({ targetRoot: nodeRoot });
  const clock = { minute: 0 };
  const now = () => new Date(BEGAN + clock.minute * MINUTE);
  const probe = { probeOwner: probeWhere(() => true), readProcessIdentity: identity };
  const store = { progressRoot: path.join(stateRoot, 'run-progress'), now };
  let pid = 9_000;
  const waiting = new Map<
    string,
    { label: string; leave: () => Promise<unknown>; needs?: string[]; short: boolean }
  >();
  const wait = async (
    label: string,
    over: {
      project?: string;
      delivery?: string;
      needs?: string[];
      short?: boolean;
      priority?: number;
    } = {},
  ) => {
    pid += 1;
    const deliveries =
      over.delivery === undefined
        ? []
        : (await namedDeliveries('product', [over.delivery], store)).ids;
    const short = over.short ?? false;
    const entry = await enterRunQueue({
      stateRoot,
      label,
      waitSeconds: 7_200,
      pid,
      project: over.project ?? 'other',
      priority: over.priority ?? 0,
      expected: { ...NOTHING_EXPECTED, short, deliveries },
      ...(over.needs ? { needs: over.needs } : {}),
      /* Two of one minute still came one after the other. */
      now: () => new Date(now().getTime() + pid - 9_001),
      ...probe,
    });
    waiting.set(entry.waitId, {
      label,
      leave: entry.leave,
      short,
      ...(over.needs ? { needs: over.needs } : {}),
    });
    return { ...entry, pid };
  };
  const ask = async (waitId?: string, over: object = {}) => {
    const known = waitId === undefined ? undefined : waiting.get(waitId);
    return await admitRun({
      stateRoot,
      concurrentRuns: places,
      label: known?.label ?? 'at once',
      ...(waitId === undefined ? {} : { waitId }),
      ...(known?.needs ? { needs: known.needs } : {}),
      now,
      ...probe,
      ...over,
    });
  };
  /** Everybody asks, the last to come first: whoever gets the place gets it by the order alone. */
  const next = async (over: object = {}): Promise<{ label: string; run: Admitted }[]> => {
    const taken: { label: string; run: Admitted }[] = [];
    for (const [waitId, { label, leave }] of [...waiting].reverse()) {
      const outcome = await ask(waitId, over);
      if (outcome.status === 'refused') continue;
      await leave();
      waiting.delete(waitId);
      taken.push({ label, run: outcome });
    }
    return taken;
  };
  const start = async (goesFirst = true) =>
    await startDelivery(
      { ...NAME, thisMachine: 'node', labels: ['by-label'], goesFirst, startedBy: null },
      store,
    );
  const end = async (state: 'installed' | 'broken-off') =>
    await endDelivery(await openDelivery(NAME, store), { state }, store);
  const line = async () =>
    (await readRunWaiters(stateRoot, { ...probe, now })).map(({ label }) => label);
  const holder = async (needs?: string[]): Promise<Admitted> => {
    const outcome = await ask(undefined, needs ? { needs } : {});
    if (outcome.status === 'refused') throw new Error(outcome.detail);
    return outcome;
  };
  return {
    ...{ stateRoot, profileFile, nodeRoot, clock, now, probe, store },
    ...{ wait, ask, next, start, end, line, holder },
  };
}

const labels = (taken: { label: string }[]) => taken.map(({ label }) => label);

for (const goesFirst of [true, false])
  test(`a run of a delivery ${goesFirst ? 'takes the resource before two that waited longer' : 'without the right takes it in its turn'}`, async () => {
    const { wait, start, holder, next, line, clock } = await node(3);
    const held = await holder(['compiler']);
    await start(goesFirst);
    await wait('tests', { needs: ['compiler'] });
    clock.minute = 1;
    await wait('gate', { needs: ['compiler'] });
    clock.minute = 2;
    await wait('build', { project: 'product', delivery: 'app', needs: ['compiler'] });
    expect(await line()).toEqual(
      goesFirst ? ['build', 'tests', 'gate'] : ['tests', 'gate', 'build'],
    );
    /* The one that holds it keeps it. */
    expect(await next()).toEqual([]);
    await held.release();
    expect(labels(await next())).toEqual([goesFirst ? 'build' : 'tests']);
  });

test('a delivery that never leaves the line lets one run over the limit pass, and then it is its turn', async () => {
  const { wait, start, holder, next, clock } = await node();
  await start();
  let held = await holder();
  await wait('tests');
  clock.minute = 1;
  await wait('gate');
  const order: [number, string][] = [];
  for (let minute = 5; minute <= 40; minute += 5) {
    clock.minute = minute;
    await wait('delivery', { project: 'product', delivery: 'app' });
    await held.release();
    const [taken] = await next();
    if (taken === undefined) throw new Error('nobody took the free place');
    order.push([minute, taken.label]);
    held = taken.run;
  }
  expect(order).toEqual([
    [5, 'delivery'],
    [10, 'delivery'],
    [15, 'delivery'],
    [20, 'tests'],
    [25, 'delivery'],
    [30, 'gate'],
    [35, 'delivery'],
    [40, 'delivery'],
  ]);
});

test('the line shows whose turn follows whose while several wait over the limit', async () => {
  const { wait, start, line, clock } = await node();
  await start();
  for (const label of ['tests', 'gate', 'late']) {
    await wait(label);
    clock.minute += 9;
  }
  const own = { project: 'product', delivery: 'app' };
  await wait('build', own);
  clock.minute = 30;
  await wait('checks', own);
  expect(await line()).toEqual(['tests', 'build', 'gate', 'checks', 'late']);
});

test('whose turn it is counts for a resource apart from the places, and a run that never began takes no turn', async () => {
  const { wait, start, holder, next, clock } = await node(2);
  await start();
  const compiler = await holder(['compiler']);
  let place = await holder();
  await wait('compiles', { needs: ['compiler'] });
  await wait('tests');
  await wait('gate');
  clock.minute = 21;
  const own = { project: 'product', delivery: 'app' };
  await wait('build', { ...own, needs: ['compiler'] });
  await wait('checks', own);
  await place.release();
  const [first] = await next();
  expect(first?.label).toBe('tests');
  /* It had its place and not the memory: it is asked again before the delivery. */
  await first?.run.release({ unstarted: true });
  await wait('tests again');
  const [second] = await next();
  expect(second?.label).toBe('gate');
  await compiler.release();
  /* The delivery is next for a place, and nobody of the others has passed it for the compiler yet. */
  const [third] = await next();
  expect(third?.label).toBe('compiles');
  if (second === undefined || third === undefined) throw new Error('expected two runs');
  place = second.run;
  await place.release();
  expect(labels(await next())).toEqual(['checks']);
});

for (const state of ['installed', 'broken-off'] as const)
  test(`once the delivery is ${state} its waiting run stands in turn again`, async () => {
    const { wait, start, end, holder, next, line, clock, stateRoot } = await node();
    await start();
    const held = await holder();
    await wait('tests');
    clock.minute = 1;
    await wait('build', { project: 'product', delivery: 'app' });
    expect(await next()).toEqual([]);
    const written = async () =>
      z
        .object({
          waiters: z.array(z.object({ label: z.string(), priority: z.number() })),
        })
        .parse(JSON.parse(await readFile(runQueueFile(stateRoot), 'utf8')))
        .waiters.map(({ label, priority }) => [label, priority])
        .sort();
    /* What the DevKits of other projects on the node read: this one is first. */
    expect(await written()).toEqual([
      ['build', 300],
      ['tests', 0],
    ]);
    await end(state);
    expect(await line()).toEqual(['tests', 'build']);
    expect(await next()).toEqual([]);
    expect(await written()).toEqual([
      ['build', 0],
      ['tests', 0],
    ]);
    await held.release();
    expect(labels(await next())).toEqual(['tests']);
  });

test('a run the delivery has by its label alone waits in turn', async () => {
  const { wait, start, line, clock } = await node();
  await start();
  await wait('tests');
  clock.minute = 1;
  await wait('by-label', { project: 'product' });
  expect(await line()).toEqual(['tests', 'by-label']);
});

test('the word of a person stands above a delivery, and does not put its own run later', async () => {
  const { wait, start, line, ask, stateRoot, now, probe, clock } = await node();
  await start();
  await wait('lint', { short: true });
  clock.minute = 1;
  const gate = await wait('gate');
  clock.minute = 2;
  await wait('site', { project: 'site' });
  clock.minute = 3;
  await wait('build', { project: 'product', delivery: 'app' });
  const raise = async (target: { project: string } | { run: string }) =>
    await raiseRuns({
      ...{ stateRoot, target, now, ...probe },
      ...{ seconds: 600, reason: 'needed now', source: null, actor: null },
    });
  expect(await line()).toEqual(['build', 'lint', 'gate', 'site']);
  await raise({ project: 'site' });
  await raise({ run: String(gate.pid) });
  expect(await line()).toEqual(['gate', 'site', 'build', 'lint']);
  await raise({ project: 'product' });
  expect(await line()).toEqual(['gate', 'site', 'build', 'lint']);
  expect(
    await ask(undefined, {
      outOfTurn: { word: { words: 'this first', source: 'message 1', once: true } },
    }),
  ).toMatchObject({ status: 'admitted' });
});

test('the place of short runs goes to the short run of a delivery first', async () => {
  const { wait, start, holder, next, ask, clock } = await node();
  await holder();
  await start();
  const lint = await wait('lint', { short: true });
  clock.minute = 1;
  const short = { places: 1 };
  const format = await wait('format', {
    ...{ project: 'product', delivery: 'app', short: true },
  });
  expect(await ask(lint.waitId, { short })).toMatchObject({
    status: 'refused',
    detail: expect.stringContaining(
      'the short place goes to "format" first, for the delivery of app to node',
    ),
  });
  expect(await ask(format.waitId, { short })).toMatchObject({ shortPlace: true });
  expect(await next({ short })).toEqual([]);
});

test('the queue says for which delivery a run goes first, and until when it may pass another', async () => {
  const { wait, start, holder, next, clock, profileFile, now, probe, nodeRoot } =
    await node();
  await writeNodeSettings(path.dirname(profileFile), { 'delivery-wait-limit': 30 });
  const delivery = await start();
  const held = await holder();
  await wait('tests');
  clock.minute = 1;
  await wait('build', { project: 'product', delivery: 'app' });
  const shown = async () => {
    const queue = await readNodeQueue({ profileFile, now, ...probe });
    if (queue.status !== 'ok') throw new Error('expected a queue');
    return { waiters: queue.waiters, lines: renderNodeQueue(queue).join('\n') };
  };
  const named = { id: delivery.id, ...NAME, machine: 'node' };
  const before = await shown();
  expect(before.waiters).toMatchObject([
    { label: 'build', priority: 0, goesFirstFor: named, deliveries: [delivery.id] },
    {
      label: 'tests',
      behindDelivery: { ...named, until: '2026-01-01T00:30:00.000Z' },
    },
  ]);
  expect(before.waiters[0]).not.toHaveProperty('behindDelivery');
  expect(before.waiters[1]).not.toHaveProperty('goesFirstFor');
  expect(before.lines).toContain(', goes first for the delivery of app to node');
  expect(before.lines).toContain(
    ', behind the delivery of app to node: from 2026-01-01T00:30:00.000Z it goes before the next run of it',
  );
  await held.release();
  expect(labels(await next())).toEqual(['build']);
  /* It is gone from the line, and the one it passed still says so. */
  expect((await shown()).waiters).toMatchObject([
    { label: 'tests', behindDelivery: named },
  ]);
  const lines: string[] = [];
  await runNodeRunQueueCli({
    ...{ args: ['show', '--json'], targetRoot: nodeRoot },
    write: (line) => lines.push(line),
  });
  expect(lines).toHaveLength(1);
});
