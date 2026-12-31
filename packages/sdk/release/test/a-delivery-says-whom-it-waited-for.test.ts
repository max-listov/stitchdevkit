import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_NEEDS_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../../src/run-progress-contract.ts';
import { type RunTime, RunTimeSchema, type RunWait } from '../../src/run-times.ts';
import { KeptDeliverySchema } from '../src/run/delivery-contract.ts';
import { deliveryTimes, runsOfDelivery } from '../src/run/delivery-stages.ts';
import { readNodeDeliveries } from '../src/run/delivery-store.ts';
import { deliveryWaiting } from '../src/run/delivery-waiting.ts';
import { createWaitLog, waitsNow } from '../src/run/run-waits.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';

/*
 * Seventeen minutes of a delivery went in line, and whose runs it had waited for was put together by hand from
 * the history of the node. A run now keeps what it waited for, and the delivery adds it up.
 */

const tempRoot = temporaryRoots();
const START = Date.parse('2026-12-01T10:00:00.000Z');
const MINUTE = 60_000;
const at = (minute: number): string => new Date(START + minute * MINUTE).toISOString();

const delivery = KeptDeliverySchema.parse({
  id: crypto.randomUUID(),
  ...{ project: 'example', product: 'app', machine: 'laptop', labels: ['build'] },
  ...{ startedAt: at(0), end: null },
});

function run(
  label: string,
  [queued, from, to]: readonly [number, number, number],
  over: Partial<RunTime> = {},
): RunTime {
  return RunTimeSchema.parse({
    ...{ schema: 'run-time/v1', id: crypto.randomUUID(), label, project: 'example' },
    ...{ kind: 'build', status: 'passed', failedStep: null, steps: [] },
    ...{ queuedAt: at(queued), startedAt: at(from), finishedAt: at(to) },
    durationMs: (to - from) * MINUTE,
    ...over,
  });
}

const holder = (over: Partial<NonNullable<RunWait['holders']>[number]>) => ({
  ...{ id: null, label: 'tests', project: 'other', deliveries: [] },
  ...over,
});

const waitingOf = (runs: readonly RunTime[], end: number) => {
  const own = runsOfDelivery(delivery, runs, new Date(at(end)));
  const { stages, spans } = deliveryTimes(own, new Date(at(0)), new Date(at(end)));
  const waiting = deliveryWaiting(delivery, own, spans);
  const inLine = stages.find(({ stage }) => stage === 'queue')?.durationMs;
  expect(waiting.ownMs + waiting.othersMs + waiting.unknownMs).toBe(inLine ?? -1);
  expect(stages.reduce((sum, { durationMs }) => sum + durationMs, 0)).toBe(end * MINUTE);
  return waiting;
};

test('the time in line is told by whom the delivery waited for, and the parts are the whole of it', () => {
  const first = run('build', [0, 0, 10]);
  const wait = (
    from: number,
    to: number,
    holders: RunWait['holders'],
    resource: string | null = null,
  ): RunWait => ({ startedAt: at(from), finishedAt: at(to), holders, resource });
  const second = run('put', [2, 30, 32], {
    deliveries: [delivery.id],
    waited: [
      /* While its own build works the delivery does not stand in line. */
      wait(2, 12, [holder({ id: first.id, label: 'build', project: 'example' })]),
      wait(12, 14, [holder({ label: 'build', project: 'example' })]),
      wait(14, 15, [holder({ deliveries: [delivery.id] })]),
      wait(15, 22, [holder({})], 'compiler'),
      wait(22, 26, [holder({}), holder({ label: 'build', project: 'example' })]),
      wait(26, 27, [holder({ label: null, project: null })], 'compiler'),
      wait(27, 29.5, null),
    ],
  });
  expect(waitingOf([first, second], 32)).toEqual({
    ownMs: 5 * MINUTE,
    othersMs: 12 * MINUTE,
    unknownMs: 3 * MINUTE,
    others: [
      { project: 'other', label: 'tests', resource: 'compiler', durationMs: 7 * MINUTE },
      { project: 'other', label: 'tests', resource: null, durationMs: 4 * MINUTE },
      { project: null, label: null, resource: 'compiler', durationMs: MINUTE },
    ],
  });
});

test('a run kept without what it waited for is not known, and one that waited for nobody is its own', () => {
  expect(waitingOf([run('build', [0, 5, 10])], 10)).toMatchObject({
    ownMs: 0,
    othersMs: 0,
    unknownMs: 5 * MINUTE,
  });
  expect(waitingOf([run('build', [0, 5, 10], { waited: [] })], 10)).toMatchObject({
    ownMs: 5 * MINUTE,
    unknownMs: 0,
  });
});

test('the waits of a run follow one another without a gap, and an answer without news changes nothing', () => {
  const clock = { minute: 0 };
  const log = createWaitLog(() => START + clock.minute * MINUTE);
  const on = (id: string) => ({ resource: null, holders: [holder({ id })] });
  const [one, two] = [crypto.randomUUID(), crypto.randomUUID()];
  expect(log.ended()).toEqual([]);
  for (const [minute, answer] of [
    [1, on(one)],
    [2, on(one)],
    [3, undefined],
    [4, on(two)],
  ] as const) {
    clock.minute = minute;
    log.waits(answer);
  }
  clock.minute = 6;
  expect(log.ended()).toEqual([
    { startedAt: at(0), finishedAt: at(4), ...on(one) },
    { startedAt: at(4), finishedAt: at(6), ...on(two) },
  ]);
});

test('devkit delivery shows whom it waited for, from the runs of the node themselves', async () => {
  const nodeRoot = await tempRoot('devkit-delivery-waits-');
  const queue = await stageRunQueue(nodeRoot, 1);
  const cli = path.resolve(import.meta.dir, '../src/devkit-cli.ts');
  const devkit = async (...args: string[]) =>
    await runProcess([process.execPath, '--no-env-file', cli, ...args], nodeRoot, {
      environmentWith: {
        [NODE_ROOT_ENVIRONMENT]: nodeRoot,
        [NODE_RUN_ENVIRONMENT]: undefined,
        [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
        [NODE_RUN_NEEDS_ENVIRONMENT]: undefined,
        [RUN_PROGRESS_ENVIRONMENT]: undefined,
      },
    });
  const started = await devkit(
    'delivery',
    'start',
    'app',
    '--project',
    'example',
    '--first',
  );
  expect(started.stdout).toContain(
    'until it ends, the runs with --delivery app go before the others on this machine',
  );
  const [holds, goes] = ['holds', 'goes'].map((name) => path.join(nodeRoot, name));
  const foreign = devkit(
    ...['run', '--label', 'tests', '--project', 'other', '--kind', 'test', '--'],
    ...['sh', '-c', `touch "${holds}"; until [ -e "${goes}" ]; do sleep 0.1; done`],
  );
  await until(() => existsSync(holds ?? ''), 60_000);
  const own = devkit(
    ...['run', '--label', 'build', '--project', 'example', '--kind', 'build'],
    ...['--delivery', 'app', '--', 'true'],
  );
  const node = { progressRoot: path.join(queue, 'run-progress') };
  const shown = async () =>
    (await devkit('delivery', 'show', 'app', '--project', 'example')).stdout;
  await until(
    async () => (await devkit('queue', '--json')).stdout.includes('goesFirstFor'),
    60_000,
  );
  /* It still waits, and is counted already. */
  expect(await shown()).toMatch(/waited for others: tests of other \d/u);
  await Bun.write(goes ?? '', '');
  expect(await foreign).toMatchObject({ exitCode: 0 });
  expect(await own).toMatchObject({ exitCode: 0 });
  const ended = await devkit(
    ...['delivery', 'end', 'app', '--project', 'example', '--build', '1'],
  );
  expect(ended.stdout).toMatch(/^waiting in line +\d.*$/mu);
  expect(ended.stdout).toMatch(/^ {2}for the runs of others +\d.*$/mu);
  const [kept] = (await readNodeDeliveries(node)).deliveries;
  const inLine = kept?.stages.find(({ stage }) => stage === 'queue')?.durationMs ?? 0;
  expect(kept?.goesFirst).toBe(true);
  expect(kept?.waiting).toMatchObject({
    unknownMs: 0,
    others: [{ project: 'other', label: 'tests', resource: null }],
  });
  expect(kept?.waiting?.othersMs).toBeGreaterThan(0);
  expect((kept?.waiting?.ownMs ?? 0) + (kept?.waiting?.othersMs ?? 0)).toBe(inLine);
});

test('a waiting run is told by those that hold the places now, since the last of them took one', () => {
  const waiter = (position: number, label: string) => ({
    ...{
      id: null,
      waitId: crypto.randomUUID(),
      position,
      label,
      pid: 1,
      project: 'other',
    },
    ...{ priority: 0, waitingSince: at(1), waitSeconds: 60, scope: null },
    ...{ launchedBy: null, kind: null, task: null, initiator: null, actor: null },
    ...{ raised: null, short: false, whyLong: null, usualMs: null },
    ...{ expectedWaitMs: null, earlierDevkit: false },
  });
  const held = {
    ...{ id: crypto.randomUUID(), label: 'tests', pid: 1, admittedAt: at(4) },
    ...{ memoryMb: null, project: 'other', scope: null, launchedBy: null, kind: null },
    ...{ task: null, initiator: null, actor: null, raised: null, outOfTurn: null },
    ...{ shortPlace: false, usualMs: null },
  };
  const [ahead, last] = [waiter(1, 'gate'), waiter(2, 'build')];
  const queue = {
    ...{ status: 'ok' as const, observedAt: at(9), concurrentRuns: 1, shortPlaces: 0 },
    ...{ holders: [held], waiters: [ahead, last], raises: [] },
  };
  const now = new Date(at(9));
  expect(waitsNow(queue, last, now)).toEqual([
    { startedAt: at(1), finishedAt: at(4), resource: null, holders: null },
    {
      ...{ startedAt: at(4), finishedAt: at(9), resource: null },
      holders: [holder({ id: held.id })],
    },
  ]);
  expect(waitsNow({ ...queue, holders: [] }, last, now)).toEqual([
    {
      ...{ startedAt: at(1), finishedAt: at(9), resource: null },
      holders: [holder({ label: 'gate' })],
    },
  ]);
});
