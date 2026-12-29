import { expect, test } from 'bun:test';
import { chmod, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  NodeDeliveriesSchema,
  type NodeDelivery,
  type RunTime,
  readNodeDeliveries,
} from 'stitchdevkit/release/run-observation';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { FIRST, taskBacklog } from '../../quality/test/fixtures/task-backlog.ts';
import { recordRun } from '../../src/run-record.ts';
import { keepRunTime, RunTimeSchema } from '../../src/run-times.ts';
import { runDeliveryCli } from '../src/run/delivery-cli.ts';
import {
  biggestLoss,
  deliveryTimes,
  runsOfDelivery,
} from '../src/run/delivery-stages.ts';
import { namedDeliveries, startDelivery } from '../src/run/delivery-store.ts';

/*
 * An update of an application took three hours, and the history knew every run of it: how long it waited, ran
 * and which step failed. It did not know that they were one delivery, so where the hours went was put together
 * by hand from the runs and from what people wrote to each other.
 */

const tempRoot = temporaryRoots();
const START = Date.parse('2026-12-01T10:00:00.000Z');
const MINUTE = 60_000;
const at = (minute: number): string => new Date(START + minute * MINUTE).toISOString();
const when = (minute: number): Date => new Date(START + minute * MINUTE);

/** A run of the product from one minute of the day to another. */
function run(
  label: string,
  kind: RunTime['kind'],
  [from, to]: readonly [number, number],
  over: Partial<RunTime> = {},
): RunTime {
  return RunTimeSchema.parse({
    schema: 'run-time/v1',
    id: crypto.randomUUID(),
    label,
    project: 'example',
    kind,
    status: 'passed',
    startedAt: at(from),
    finishedAt: at(to),
    durationMs: (to - from) * MINUTE,
    failedStep: null,
    steps: [],
    stepsJudged: true,
    ...over,
  });
}

const step = (name: string, status: 'passed' | 'failed', from: number, to: number) => ({
  name,
  wave: 1,
  status,
  startedAt: at(from),
  finishedAt: at(to),
  durationMs: (to - from) * MINUTE,
});

/** The stages that took time, in minutes. */
const minutes = (stages: NodeDelivery['stages']) =>
  Object.fromEntries(
    stages.flatMap(({ stage, durationMs }) =>
      durationMs === 0 ? [] : [[stage, durationMs / MINUTE]],
    ),
  );

const timesOf = (runs: readonly RunTime[], end: number) =>
  deliveryTimes(runs, when(0), when(end));

test('every minute of a delivery is in one stage, and time without a run is a pause', () => {
  const { stages, spans } = timesOf(
    [
      run('build', 'build', [10, 20], { queuedAt: at(5) }),
      run('tests', 'test', [20, 30], { status: 'failed' }),
      run('tests', 'test', [40, 52]),
      run('put', 'release', [52, 60]),
    ],
    60,
  );
  expect(minutes(stages)).toEqual({
    pause: 15,
    queue: 5,
    build: 10,
    'first-pass': 10,
    'repeat-after-red': 12,
    install: 8,
  });
  expect(stages.reduce((sum, { durationMs }) => sum + durationMs, 0)).toBe(60 * MINUTE);
  expect(spans.map(({ stage, startedAt }) => [stage, startedAt])).toEqual([
    ['pause', at(0)],
    ['queue', at(5)],
    ['build', at(10)],
    ['first-pass', at(20)],
    ['pause', at(30)],
    ['repeat-after-red', at(40)],
    ['install', at(52)],
  ]);
  for (const [index, { finishedAt }] of spans.entries())
    expect(finishedAt).toBe(spans[index + 1]?.startedAt ?? at(60));
});

test('of runs beside each other the one that ends last has the time, and both are counted as spent', () => {
  const { stages } = timesOf(
    [
      run('build', 'build', [0, 4]),
      run('tests', 'test', [1, 10]),
      /* It waits while others of the delivery work: nobody stood still for it until they were done. */
      run('put', 'release', [15, 20], { queuedAt: at(2) }),
    ],
    20,
  );
  expect(minutes(stages)).toEqual({
    build: 1,
    'first-pass': 9,
    queue: 5,
    install: 5,
  });
  expect(stages.find(({ stage }) => stage === 'build')).toMatchObject({
    spentMs: 4 * MINUTE,
    runs: 1,
  });
});

test('a repeat after a red is told from a part nobody had got to and from a repeat of a green one', () => {
  const red = run('parts', 'acceptance', [0, 10], {
    status: 'failed',
    failedStep: 'menu',
    steps: [step('list', 'passed', 0, 4), step('menu', 'failed', 4, 10)],
  });
  const again = run('parts', 'acceptance', [10, 22], {
    steps: [
      step('list', 'passed', 10, 13),
      step('menu', 'passed', 13, 18),
      step('colours', 'passed', 18, 22),
    ],
  });
  expect(minutes(timesOf([red, again], 22).stages)).toEqual({
    'first-pass': 14,
    repeat: 3,
    'repeat-after-red': 5,
  });
  /* Without steps that say which of them failed, the run is judged whole. */
  const unjudged = { ...again, stepsJudged: false };
  expect(minutes(timesOf([red, unjudged], 22).stages)).toEqual({
    'first-pass': 10,
    'repeat-after-red': 12,
  });
  const stopped = run('tests', 'test', [0, 3], { status: 'aborted' });
  expect(minutes(timesOf([stopped, run('tests', 'test', [3, 9])], 9).stages)).toEqual({
    'first-pass': 3,
    repeat: 6,
  });
});

test('a run inside another has the time it takes from it', () => {
  const put = run('put', 'release', [0, 10]);
  const inner = run('compile', 'build', [1, 8], { parentId: put.id, project: null });
  const delivery = {
    id: crypto.randomUUID(),
    project: 'example',
    labels: ['put'],
    startedAt: at(0),
  };
  const own = runsOfDelivery(delivery, [inner, put], when(10));
  expect(own.map(({ label }) => label).sort()).toEqual(['compile', 'put']);
  expect(minutes(timesOf(own, 10).stages)).toEqual({ build: 7, install: 3 });
});

test('the runs of a delivery are those of its labels and those that name it, and no run of another', () => {
  const delivery = {
    id: crypto.randomUUID(),
    project: 'example',
    labels: ['tests'],
    startedAt: at(10),
  };
  const mine = run('tests', 'test', [11, 12]);
  const named = run('odd', 'test', [12, 13], { deliveries: [delivery.id] });
  const others = [
    run('tests', 'test', [11, 12], { deliveries: [crypto.randomUUID()] }),
    run('tests', 'test', [11, 12], { project: 'another' }),
    run('odd', 'test', [11, 12]),
    run('tests', 'test', [1, 9]),
    run('tests', 'test', [31, 40]),
  ];
  expect(runsOfDelivery(delivery, [...others, mine, named], when(30))).toEqual([
    mine,
    named,
  ]);
});

test('the biggest loss is waiting, repeats and pauses whole, and of a needed stage what is over the best', () => {
  const stages = (install: number, pause: number) =>
    timesOf([run('put', 'release', [0, install])], install + pause).stages;
  expect(biggestLoss(stages(30, 5), [])).toEqual({
    stage: 'pause',
    lostMs: 5 * MINUTE,
    whole: true,
  });
  expect(biggestLoss(stages(30, 5), [stages(12, 1), stages(20, 1)])).toEqual({
    stage: 'install',
    lostMs: 18 * MINUTE,
    whole: false,
  });
  expect(biggestLoss(stages(30, 0), [])).toBeNull();
});

/** `devkit delivery` for a node whose runs are in a folder of the test. */
async function node(now = 24 * 60) {
  const progressRoot = path.join(await tempRoot('delivery-'), 'run-progress');
  await mkdir(progressRoot, { mode: 0o700 });
  const environment = {
    XDG_CONFIG_HOME: path.join(path.dirname(progressRoot), 'config'),
  };
  await mkdir(path.join(environment.XDG_CONFIG_HOME, 'devkit'), { recursive: true });
  await writeFile(
    path.join(environment.XDG_CONFIG_HOME, 'devkit/owner.json'),
    JSON.stringify({ schema: 'devkit-owner/v1', timeZone: 'Asia/Tokyo' }),
  );
  const clock = { now };
  const devkit = async (...args: string[]) => {
    const said: string[] = [];
    const say = (line: string) => said.push(line);
    const exitCode = await runDeliveryCli([...args, '--project', 'example'], {
      cwd: progressRoot,
      environment,
      progressRoot,
      now: () => when(clock.now),
      out: say,
      err: say,
    });
    return { exitCode, said: said.join('\n') };
  };
  const keep = async (...runs: RunTime[]) => {
    for (const one of runs) await keepRunTime(progressRoot, one, 'private');
  };
  const read = async () =>
    (await readNodeDeliveries({ progressRoot, now: () => when(clock.now) })).deliveries;
  return { progressRoot, devkit, keep, read, clock };
}

test('one command shows a delivery beside the earlier ones and names the biggest loss', async () => {
  const { devkit, keep, read } = await node();
  await keep(
    run('app-tests', 'test', [0, 20]),
    run('put', 'release', [20, 30]),
    run('app-tests', 'test', [100, 120], { status: 'failed' }),
    run('app-tests', 'test', [120, 145]),
    run('put', 'release', [150, 158]),
  );
  const first = await devkit(
    ...['start', 'app', '--machine', 'laptop', '--label', 'app-tests', '--label', 'put'],
    ...['--since', at(0)],
  );
  expect(first).toMatchObject({ exitCode: 0 });
  expect(first.said).not.toContain('no run of example');
  expect(
    (await devkit('start', 'web', '--label', 'put', '--label', 'putt')).said,
  ).toContain('no run of example with the label putt is kept on this machine');
  expect((await devkit('start', 'app')).said).toContain('delivery-already-open');
  expect(await devkit('end', 'app', '--build', 'one', '--at', at(30))).toMatchObject({
    exitCode: 0,
  });
  /* The second delivery says nothing of its machine and runs: they are those of the first. */
  expect((await devkit('start', 'app', '--since', at(100))).said).toContain(
    'its runs: app-tests, put',
  );
  const second = await devkit('end', 'app', '--build', 'two', '--at', at(158));
  /* The hours are the owner's, and the columns leave out the offset the first line has. */
  expect(second.said).toMatch(/^stage +12-01 21:38 +12-01 19:30$/m);
  expect(second.said).toMatch(/^app to laptop · example: .*build two, 58 min 0 s$/m);
  expect(second.said).toMatch(/^repeats after red +25 min 0 s \(43%\) +-$/m);
  expect(second.said).toContain(
    '28 min 0 s longer than the delivery before it, the most in repeats after red: 25 min 0 s longer',
  );
  expect(second.said).toContain(
    'biggest loss: repeats after red, 25 min 0 s, the most of it app-tests',
  );
  expect(second.said).toContain('longest pauses: 5 min 0 s from 2026-12-01 21:25 +09:00');
  expect((await devkit('start', 'app', '--since', at(200))).said).toContain('is open');
  expect((await devkit('show', 'app')).said).not.toContain('than the delivery before it');
  expect(
    (await devkit('end', 'app', '--build', 'three', '--at', at(210))).said,
  ).toContain(
    '48 min 0 s shorter than the delivery before it, the most in repeats after red: 25 min 0 s shorter',
  );
  const json = NodeDeliveriesSchema.parse(
    JSON.parse((await devkit('show', 'app', '--json')).said),
  );
  expect(json.deliveries.map(({ build }) => build)).toEqual(['three', 'two', 'one']);
  for (const { stages, durationMs } of await read())
    expect(stages.reduce((sum, stage) => sum + stage.durationMs, 0)).toBe(durationMs);
});

test('a delivery that broke off is seen as one, said or not, and does not hold the next', async () => {
  const { devkit, keep, read, clock } = await node();
  await keep(run('build', 'build', [0, 10]), run('build', 'build', [30, 40]));
  await devkit('start', 'site', '--label', 'build', '--since', at(0));
  await devkit('stop', 'site', '--reason', 'the disk is full', '--at', at(20));
  await devkit('start', 'site', '--since', at(25));
  clock.now = 60;
  expect((await read())[0]).toMatchObject({ state: 'open', endedAt: null });
  clock.now = 24 * 60;
  const [silent, stopped] = await read();
  expect(stopped).toMatchObject({
    state: 'broken-off',
    endedAt: at(20),
    reason: 'the disk is full',
  });
  /* Nobody ended this one: its time goes to the last sign of it and no further. */
  expect(silent).toMatchObject({
    state: 'broken-off',
    endedAt: at(40),
    durationMs: 15 * MINUTE,
  });
  expect((await devkit('show', 'site')).said).toContain(
    'broken off 2026-12-01 19:40 +09:00',
  );
});

test('what an earlier delivery lost stays when its runs are gone, and the runs of another machine count', async () => {
  const { devkit, keep, read, progressRoot } = await node();
  await keep(run('put', 'release', [50, 60]));
  const elsewhere = path.join(progressRoot, 'elsewhere.json');
  const gate = run('gate', 'gate', [0, 50]);
  await writeFile(
    elsewhere,
    JSON.stringify({ schema: 'run-history/v1', histories: [{ runs: [gate] }] }),
  );
  await devkit('start', 'server', '--label', 'gate', '--label', 'put', '--since', at(0));
  const wrong = await devkit('end', 'server', '--build', '1', '--at', at(-5));
  expect(wrong).toMatchObject({ exitCode: 1 });
  expect(wrong.said).toContain('delivery-end-out-of-range');
  await devkit('end', 'server', '--build', '1', '--at', at(60), '--runs', elsewhere);
  await rm(path.join(progressRoot, 'history/runs'), { recursive: true });
  const [kept] = await read();
  expect(minutes(kept?.stages ?? [])).toEqual({ 'first-pass': 50, install: 10 });
});

test('every account of the node writes the deliveries: the folder, the lock and the file are the group’s', async () => {
  const progressRoot = path.join(await tempRoot('delivery-group-'), 'run-progress');
  await mkdir(progressRoot);
  await chmod(progressRoot, 0o770);
  await startDelivery(
    { project: 'example', product: 'app', thisMachine: 'node', startedBy: null },
    { progressRoot },
  );
  const directory = path.join(progressRoot, 'history/deliveries');
  const [file] = (await readdir(directory)).filter((name) => name.endsWith('.json'));
  const groupOf = async (name: string) =>
    ((await stat(path.join(directory, name))).mode >> 3) & 7;
  expect(await groupOf('.')).toBe(7);
  expect(await groupOf('locks')).toBe(7);
  expect(await groupOf(file ?? '')).toBe(6);
});

test('a run names the delivery it is a part of, by its product, and the record keeps it', async () => {
  const { devkit, progressRoot, read, clock } = await node(0);
  await devkit('start', 'app');
  const { ids, notOpen } = await namedDeliveries('example', ['app', 'other'], {
    progressRoot,
  });
  expect(ids).toEqual((await read()).map(({ id }) => id));
  expect(notOpen).toEqual(['other']);
  const recorder = await recordRun(
    {
      root: progressRoot,
      visibility: 'private',
      id: crypto.randomUUID(),
      parentId: null,
      label: 'odd',
      kind: 'test',
      project: 'example',
      actor: null,
      task: null,
      deliveries: ids,
      queuedAt: null,
      environment: {},
      cwd: null,
      scopeUnit: null,
    },
    { planned: async () => null, report: () => {}, now: () => when(0) },
  );
  clock.now = 7;
  /* It goes on: the delivery already has its time. */
  expect(minutes((await read())[0]?.stages ?? [])).toEqual({ 'first-pass': 7 });
  await recorder.end('passed', { startedAt: when(0), finishedAt: when(5) });
  expect(minutes((await read())[0]?.stages ?? [])).toEqual({ 'first-pass': 5, pause: 2 });
});

test('what an installer says of a build ends the delivery that was under way', async () => {
  const { root, task } = await taskBacklog();
  const progressRoot = path.join(root, '../run-progress');
  await mkdir(progressRoot, { mode: 0o700 });
  const say = async (machine: string) => {
    await writeFile(
      path.join(root, 'said.json'),
      JSON.stringify({
        schema: 'task-delivery/v1',
        product: 'app',
        machine,
        build: '42',
        installedAt: at(30),
        covers: ['app/**'],
        differs: [],
      }),
    );
    return (await task(FIRST, 'delivered', '--from', 'said.json')).said;
  };
  expect(await say('laptop')).not.toContain('delivery');
  await runDeliveryCli(['start', 'app', '--machine', 'laptop', '--since', at(0)], {
    cwd: root,
    environment: {},
    progressRoot,
    out: () => {},
    err: () => {},
  });
  expect(await say('phone')).toContain('is to laptop and not to phone; it was not ended');
  expect(await say('laptop')).toContain('installed 2026-12-01 17:30 +07:00, build 42');
  const { deliveries } = await readNodeDeliveries({ progressRoot });
  expect(deliveries).toMatchObject([
    { state: 'installed', endedAt: at(30), build: '42' },
  ]);
});

test('devkit delivery is a command of the program, and refuses what it does not know', async () => {
  const cli = path.resolve(import.meta.dir, '../src/devkit-cli.ts');
  const call = (...args: string[]) =>
    runProcess(
      [process.execPath, '--no-env-file', cli, 'delivery', ...args],
      import.meta.dir,
    );
  const [help, unknown, nameless] = await Promise.all([
    call('--help'),
    call('begin', 'app'),
    call('end', 'app', '--project', 'example'),
  ]);
  expect(help).toMatchObject({ exitCode: 0 });
  expect(help.stdout).toContain('devkit delivery start <product>');
  expect(unknown).toMatchObject({ exitCode: 64 });
  expect(nameless.stderr).toContain('devkit delivery end needs --build <build>');
});
