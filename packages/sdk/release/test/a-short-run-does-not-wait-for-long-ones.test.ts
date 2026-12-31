import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { z } from 'zod';
import { runProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../../src/run-progress-contract.ts';
import { type RunTime, RunTimeSchema } from '../../src/run-times.ts';
import { measuredMemory, neededMemory } from '../src/node/known-run.ts';
import { admissionWaitsOut } from '../src/node/run-line.ts';
import { renderNodeQueue } from '../src/node/run-queue-cli.ts';
import { admitRun, type RunAdmissionOutcome } from '../src/run/admission.ts';
import { changeRunRaises, enterRunQueue } from '../src/run/admission-queue.ts';
import { NodeQueueSnapshotSchema } from '../src/run/node-queue.ts';
import { type RunExpectation, readRunExpected } from '../src/run/run-expected.ts';
import {
  orderRunWaiters,
  RUN_WAITER_AGING_SECONDS,
  SHORT_RUNS_BEFORE_LONG,
} from '../src/run/run-line-order.ts';
import { estimateRunWaits } from '../src/run/run-wait-estimate.ts';
import { SHORT_RUN_SECONDS, whyLongRun } from '../src/run/short-place.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/*
 * With both places held by long checks, a build of two minutes waited more than an hour in the same
 * line. The place beside them is given by what the command did before, never by what a run says of
 * itself, and it moves nobody back.
 */

const tempRoot = temporaryRoots();
const RUN_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');
const QUEUE_CLI = path.resolve(import.meta.dir, '../src/node/run-queue-cli.ts');
/** Long enough for its memory to be read, which happens a tenth of a second after the start. */
const QUICK = 'setTimeout(() => {}, 1_500)';
const BEGAN = Date.parse('2026-01-01T00:00:00Z');

function ran(seconds: number, given: Partial<RunTime> = {}): RunTime {
  return RunTimeSchema.parse({
    schema: 'run-time/v1',
    id: crypto.randomUUID(),
    label: 'app-build',
    project: 'app-alpha',
    kind: 'build',
    status: 'passed',
    startedAt: new Date(BEGAN).toISOString(),
    finishedAt: new Date(BEGAN + seconds * 1_000).toISOString(),
    durationMs: seconds * 1_000,
    failedStep: null,
    steps: [],
    command: 'build',
    ...given,
  });
}

const isShortRun = (runs: RunTime[], command: string) =>
  whyLongRun(runs, command) === null;

describe('what makes a run short', () => {
  const short = [ran(100), ran(120), ran(SHORT_RUN_SECONDS)];
  const over = SHORT_RUN_SECONDS + 1;

  test('one passed run of the same command, while most of them are inside the limit', () => {
    expect(isShortRun(short, 'build')).toBe(true);
    expect(isShortRun(short.slice(2), 'build')).toBe(true);
    /* A run that broke off early says nothing of how long it takes, and takes nothing back. */
    const broken = (times: number) =>
      Array.from({ length: times }, () => ran(2, { status: 'failed' }));
    expect(isShortRun(broken(4), 'build')).toBe(false);
    expect(isShortRun([ran(100), ...broken(20)], 'build')).toBe(true);
    expect(isShortRun([ran(over), ...broken(20)], 'build')).toBe(false);
    /* It stays known by itself when another command of the label is long. */
    expect(isShortRun([...short, ran(over, { command: 'all' })], 'build')).toBe(true);
  });

  test('a new command is short when most of the last runs of its label were', () => {
    /* An earlier DevKit kept no command, and a path in the arguments makes a new one each time. */
    const label = [
      ran(20, { command: null }),
      ran(30, { command: null }),
      ran(25, { command: 'build /tmp/1' }),
    ];
    expect(isShortRun(label, 'build /tmp/2')).toBe(true);
    expect(isShortRun(label.slice(1), 'build /tmp/2')).toBe(false);
    /* A long command under the label does not take that away, in the short place or out of it. */
    const everything = (shortPlace: boolean) =>
      ran(over, { command: 'build --everything', shortPlace });
    const mixed = [...label, everything(false), everything(true)];
    expect(isShortRun(mixed, 'build /tmp/2')).toBe(true);
    expect(isShortRun([...mixed, everything(false)], 'build /tmp/2')).toBe(false);
    /* The command that was long is not made short by the label. */
    const later = Array.from({ length: 10 }, () => ran(20, { command: null }));
    expect(isShortRun([...mixed, ...later], 'build --everything')).toBe(false);
  });

  test('a run slowed by a loaded machine does not make a short one long', () => {
    for (const status of ['passed', 'failed', 'aborted'] as const) {
      const runs = (long: number, within: number) => [
        ...Array.from({ length: within }, () => ran(60)),
        ...Array.from({ length: long }, () => ran(over, { status })),
      ];
      expect(isShortRun(runs(1, 9), 'build')).toBe(true);
      expect(isShortRun(runs(4, 6), 'build')).toBe(true);
      /* Half of them over the limit is no longer a slow day. The runs before the last ten say nothing. */
      expect(isShortRun(runs(5, 5), 'build')).toBe(false);
      expect(isShortRun(runs(5, 50), 'build')).toBe(false);
      expect(isShortRun(runs(1, 1), 'build')).toBe(false);
      expect(isShortRun([...runs(1, 1), ran(60)], 'build')).toBe(true);
    }
  });

  test('one failed run on a loaded machine does not outweigh what the label knows', () => {
    const stuck = ran(245, { status: 'failed' });
    /* The runs an earlier DevKit wrote name no command: they are the label's alone. */
    const label = (within: number, long: number) => [
      ...Array.from({ length: within }, () => ran(70, { command: null })),
      ...Array.from({ length: long }, () => ran(over, { command: null })),
    ];
    expect(isShortRun([...label(18, 1), stuck], 'build')).toBe(true);
    /* A failure inside the limit after it adds nothing either way. */
    const failedEarly = ran(77, { status: 'failed' });
    expect(isShortRun([...label(18, 1), stuck, failedEarly], 'build')).toBe(true);
    /* It is the command that answers once it passed, or went over a few times. */
    expect(isShortRun([...label(18, 1), stuck, ran(over)], 'build')).toBe(false);
    expect(isShortRun([...label(18, 0), stuck, stuck], 'build')).toBe(true);
    expect(isShortRun([...label(18, 0), stuck, stuck, stuck], 'build')).toBe(false);
    /* Nothing speaks for it where the label knows as little. */
    expect(isShortRun([...label(2, 0), stuck], 'build')).toBe(false);
  });

  test('a run that goes as a long one says why', () => {
    const why = (runs: RunTime[], command = 'build') => whyLongRun(runs, command);
    expect(why(short)).toBeNull();
    expect(why([ran(60), ran(over)])).toBe(
      '1 of the last 2 runs of this command took over 3 min',
    );
    expect(why([ran(over), ran(over), ran(60)], 'build /tmp/2')).toBe(
      '2 of the last 3 runs of its label took over 3 min',
    );
    expect(why([ran(60)], 'build /tmp/2')).toBe(
      'no run of this command passed yet, and its label has 1 of the 3 passed runs it takes',
    );
    expect(why([ran(over)])).toBe(
      'the only finished run of this command took over 3 min',
    );
  });

  test('it needs what it names, or what its last runs took, or a sixteenth of the machine', async () => {
    const took = (peakMemoryBytes: number | null, command = 'build') =>
      ran(60, { command, usage: { cpuMs: 1, peakMemoryBytes } });
    const runs = [took(400), took(800), took(null), took(4_000, 'build --all')];
    expect(measuredMemory(runs, 'build')).toMatchObject({
      bytes: 1_000,
      peakBytes: 800,
      runs: 2,
    });
    /* A new command is counted at the most its label took. */
    expect(measuredMemory(runs, 'build /tmp/2')?.bytes).toBe(5_000);
    expect(measuredMemory([took(null)], 'build')).toBeNull();
    /* A run of broken code says nothing of the next one, unless no other was measured. */
    const broken = { ...took(9_000), status: 'failed' as const };
    expect(measuredMemory([...runs, broken], 'build')?.peakBytes).toBe(800);
    expect(measuredMemory([broken], 'build')?.peakBytes).toBe(9_000);
    const memory = measuredMemory([took(8 * 1_024 ** 3)], 'build');
    expect(neededMemory({ memory, memoryMb: undefined })).toEqual({
      bytes: 10 * 1_024 ** 3,
      from: `a quarter more than the 8.0 GiB of its run that ended ${memory?.at}, the most of its last 1 measured; --memory-mb names another one`,
    });
    expect(neededMemory({ memory, memoryMb: 1 })).toEqual({
      bytes: 1_048_576,
      from: 'what --memory-mb says',
    });
    expect(neededMemory({ memory: null, memoryMb: undefined }, 16_000)).toEqual({
      bytes: 1_000,
      from: 'a sixteenth of this machine, because none of its runs was measured; --memory-mb names another one',
    });
  });
});

describe('the order of the line', () => {
  const at = (seconds: number) => new Date(BEGAN + seconds * 1_000);
  const waiting = (waitId: string, seconds: number, priority = 0) => ({
    waitId,
    priority,
    waitingSince: at(seconds).toISOString(),
  });
  const known = (usualSeconds: number | null, passed = 0) => ({
    usualMs: usualSeconds === null ? null : usualSeconds * 1_000,
    short: usualSeconds !== null && usualSeconds <= SHORT_RUN_SECONDS,
    whyLong: null,
    passed,
    resourcePlace: false,
    deliveries: [],
    shortOfMemory: null,
  });
  const order = (
    waiters: ReturnType<typeof waiting>[],
    expected: Record<string, ReturnType<typeof known>>,
    now = 60,
  ) =>
    orderRunWaiters(waiters, {
      expected: new Map(Object.entries(expected)),
      now: at(now),
    })
      .map(({ waitId }) => waitId)
      .join(' ');

  test('short ones pass a raised project and an aged run, and only a run raised by name passes them', () => {
    const line = [
      waiting('aged', 0, 100),
      waiting('raised', 1, 200),
      waiting('named', 2, 300),
      waiting('lint', 3),
      waiting('format', 4),
    ];
    const expected = {
      aged: known(900),
      raised: known(1_800),
      named: known(1_800),
      lint: known(60),
      format: known(20),
    };
    expect(order(line, expected)).toBe('named format lint raised aged');
  });

  test('the long run that is next is passed by three short ones, and then it is its turn', () => {
    const line = [waiting('gate', 0), waiting('check', 1), waiting('lint', 2)];
    const passed = (times: number) => ({
      gate: known(900, times),
      check: known(1_000),
      lint: known(60),
    });
    expect(order(line, passed(SHORT_RUNS_BEFORE_LONG - 1))).toBe('lint gate check');
    expect(order(line, passed(SHORT_RUNS_BEFORE_LONG))).toBe('gate lint check');
    /* A project raised after that is first among the long ones, as its word says. */
    expect(
      order([...line, waiting('raised', 3, 200)], {
        ...passed(SHORT_RUNS_BEFORE_LONG),
        raised: known(1_800),
      }),
    ).toBe('lint raised gate check');
  });

  test('among equals the shorter goes first, until the longer has waited half an hour', () => {
    const line = [
      waiting('unknown', 0),
      waiting('hour', 1),
      waiting('ten-minutes', RUN_WAITER_AGING_SECONDS - 10),
    ];
    const expected = { hour: known(3_600), 'ten-minutes': known(600) };
    const early = RUN_WAITER_AGING_SECONDS - 5;
    expect(order(line, expected, early)).toBe('ten-minutes hour unknown');
    expect(order(line, expected, RUN_WAITER_AGING_SECONDS + 5)).toBe(
      'unknown hour ten-minutes',
    );
  });
});

test('a wait is said from what the runs before it usually take, and only where that is known', () => {
  const minute = 60_000;
  const held = (usual: number | null, elapsed: number, shortPlace = false) => ({
    usualMs: usual === null ? null : usual * minute,
    elapsedMs: elapsed * minute,
    shortPlace,
  });
  const waits = (usual: number | null) => ({
    usualMs: usual === null ? null : usual * minute,
    short: usual !== null && usual <= 3,
  });
  const estimate = (
    holders: ReturnType<typeof held>[],
    waiters: ReturnType<typeof waits>[],
  ) =>
    estimateRunWaits({ concurrentRuns: 2, shortPlaces: 1, holders, waiters }).map(
      (wait) => wait && wait / minute,
    );
  /* The short ones pass through their own place; the long ones take the places as they are freed. */
  expect(
    estimate(
      [held(30, 10), held(20, 15), held(2, 1, true)],
      [waits(1), waits(2), waits(10), waits(10)],
    ),
  ).toEqual([1, 2, 5, 15]);
  /* A run that has already outlived its usual time has no honest finish estimate; only another known place sets an ETA. */
  expect(estimate([held(30, 45), held(60, 0)], [waits(10)])).toEqual([60]);
  expect(estimate([held(30, 45), held(20, 25)], [waits(10)])).toEqual([null]);
  expect(
    estimateRunWaits({
      concurrentRuns: 1,
      shortPlaces: 0,
      holders: [held(4, 5)],
      waiters: [waits(1)],
    }),
  ).toEqual([null]);
  const overdueLines = renderNodeQueue(
    NodeQueueSnapshotSchema.parse({
      status: 'ok',
      observedAt: new Date(BEGAN + 300_000).toISOString(),
      concurrentRuns: 1,
      shortPlaces: 1,
      holders: [
        {
          id: '00000000-0000-4000-8000-000000000000',
          label: 'long-gate',
          pid: 1234,
          project: 'app-alpha',
          admittedAt: new Date(BEGAN).toISOString(),
          memoryMb: 512,
          scope: null,
          launchedBy: null,
          kind: 'gate',
          initiator: null,
          actor: null,
          task: null,
          outOfTurn: null,
          raised: null,
          shortPlace: false,
          usualMs: 280_000,
        },
      ],
      waiters: [
        {
          id: null,
          waitId: '00000000-0000-4000-8000-000000000001',
          position: 1,
          label: 'app-deploy',
          pid: 5678,
          project: 'app-alpha',
          priority: 0,
          waitingSince: new Date(BEGAN + 250_000).toISOString(),
          waitSeconds: 7200,
          scope: null,
          launchedBy: null,
          kind: 'release',
          initiator: null,
          actor: null,
          task: null,
          raised: null,
          short: false,
          usualMs: 45_000,
          expectedWaitMs: null,
          whyLong: null,
          earlierDevkit: false,
        },
      ],
      raises: [],
    }),
  );
  expect(overdueLines.join('\n')).toContain('usually 4 min 40 s (past usual)');
  expect(overdueLines.join('\n')).not.toContain('starts in about');
  /* Nobody waits for a place whose run nobody knows the length of. */
  expect(estimate([held(null, 5), held(10, 0)], [waits(null), waits(5)])).toEqual([
    10,
    null,
  ]);
  /* With one run above the number of places the first to end frees none. */
  expect(estimate([held(5, 0), held(10, 0), held(20, 0)], [waits(5)])).toEqual([10]);
});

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

test('it starts beside full places and a raised project, one at a time, and takes nobody the place', async () => {
  const stateRoot = await tempRoot('devkit-short-place-');
  const now = () => new Date(BEGAN);
  const probe = { probeOwner: probeWhere(() => true), readProcessIdentity: identity };
  const ask = (label: string, options: Partial<Parameters<typeof admitRun>[0]> = {}) =>
    admitRun({ stateRoot, concurrentRuns: 2, label, now, ...probe, ...options });
  let refusal: string | null = null;
  const short = { places: 1 };
  const machineBusy = async () => refusal;
  const long = [granted(await ask('first')), granted(await ask('second'))];
  const waiting = await enterRunQueue({
    stateRoot,
    label: 'product-gate',
    project: 'product',
    waitSeconds: 7_200,
    now,
    pid: 9_001,
    ...probe,
  });
  await changeRunRaises({ stateRoot, now, ...probe }, (_, raises) => ({
    ...raises,
    raises: [
      {
        id: crypto.randomUUID(),
        target: { kind: 'project', project: 'product' },
        reason: 'first today',
        source: null,
        actor: null,
        raisedAt: now().toISOString(),
        until: new Date(BEGAN + 3_600_000).toISOString(),
      },
    ],
  }));

  expect(await ask('ordinary')).toMatchObject({ reason: 'run-admission-full' });
  refusal = 'it starts beside the others when its memory fits';
  const tight = await ask('build', { short, machineBusy });
  expect(tight).toMatchObject({
    reason: 'run-admission-machine-busy',
    detail: expect.stringContaining('it starts beside the others when its memory fits'),
  });
  expect(admissionWaitsOut(tight.status === 'refused' ? tight.reason : '')).toBe(true);
  refusal = null;
  const build = granted(await ask('build', { short, machineBusy }));
  expect(build).toMatchObject({ shortPlace: true, held: 3, limit: 2 });
  expect(await ask('lint', { short })).toMatchObject({
    detail: expect.stringContaining('the short place is held by "build"'),
  });

  /* A long run ends while the short one works: its place is the next in line's at once. */
  await long[0]?.release();
  expect(await ask('ordinary')).toMatchObject({ reason: 'run-admission-queued' });
  const next = granted(await ask('product-gate', { waitId: waiting.waitId }));
  expect(next.shortPlace).toBe(false);
  await waiting.leave();

  /* The word of a person is counted beside it, not instead of it. */
  const word = { words: 'now, out of turn', source: 'message 1' };
  granted(await ask('urgent', { outOfTurn: { word } }));
  await build.release();
  expect(granted(await ask('lint', { short })).shortPlace).toBe(true);

  /* With an ordinary place free it takes that one, like any run. */
  await next.release();
  await long[1]?.release();
  expect(granted(await ask('format', { short })).shortPlace).toBe(false);
});

test('devkit run gives it to the command it knows, and to a new command of a label whose runs were short', async () => {
  const nodeRoot = await tempRoot('devkit-short-place-node-');
  await stageRunQueue(nodeRoot, 1);
  const env = Object.fromEntries(
    Object.entries({
      ...Bun.env,
      [NODE_ROOT_ENVIRONMENT]: nodeRoot,
      [NODE_RUN_ENVIRONMENT]: undefined,
      [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
      [RUN_PROGRESS_ENVIRONMENT]: undefined,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const command = (
    label: string,
    script: string,
    flags: string[] = [],
  ): [string, ...string[]] => [
    process.execPath,
    ...['--no-env-file', RUN_CLI, '--label', label, '--kind', 'build'],
    ...['--project', 'app-alpha', ...flags, '--', process.execPath, '-e', script],
  ];
  const end = (argv: [string, ...string[]]) =>
    runProcess(argv, nodeRoot, { environment: env });
  const holders = async () => {
    const said = await end([
      process.execPath,
      '--no-env-file',
      QUEUE_CLI,
      'show',
      '--json',
    ]);
    const read = NodeQueueSnapshotSchema.parse(JSON.parse(said.stdout));
    if (read.status !== 'ok') throw new Error(said.stdout);
    return read.holders;
  };
  const sized = ['--memory-mb', '1', '--no-wait'];
  for (let run = 0; run < 3; run += 1)
    expect((await end(command('build', QUICK, sized))).exitCode).toBe(0);
  expect((await end(command('format', QUICK, sized))).exitCode).toBe(0);

  const long = spawnUnderTest(command('gate', 'setInterval(() => {}, 1_000)'), {
    cwd: nodeRoot,
    env,
    stdout: 'ignore',
    stderr: 'ignore',
  });
  try {
    await until(async () => (await holders()).length === 1, 45_000);
    const known = await end(command('build', QUICK, sized));
    expect(known.stderr).toContain('this run in the short place');
    expect(known.exitCode).toBe(0);
    const renamed = await end(command('build', `${QUICK}; void 0`, sized));
    expect(renamed.stderr).toContain('this run in the short place');
    expect((await end(command('format', QUICK, sized))).stderr).toContain(
      'this run in the short place',
    );
    /* A label nobody ran, however short its command is. */
    expect((await end(command('lint', QUICK, sized))).exitCode).toBe(75);
    /* Its earlier runs were measured, so it need not name what it needs. */
    const unsized = await end(command('build', QUICK, ['--no-wait']));
    expect(unsized.stderr).toContain('this run in the short place');
    expect(unsized.exitCode).toBe(0);
    const huge = await end(
      command('build', QUICK, ['--memory-mb', '9999999', '--no-wait']),
    );
    expect(huge.exitCode).toBe(75);
    expect(huge.stderr).toContain('when its memory fits: it needs ');
    expect((await holders()).map(({ label }) => label)).toEqual(['gate']);
  } finally {
    long.kill('SIGTERM');
    await long.exited;
  }
  const history = await end([
    process.execPath,
    ...['--no-env-file', RUN_CLI, 'history', '--label', 'build'],
    ...['--project', 'app-alpha', '--json'],
  ]);
  const { histories } = z
    .object({ histories: z.array(z.object({ runs: z.array(RunTimeSchema) })) })
    .parse(JSON.parse(history.stdout));
  const kept = histories.flatMap(({ runs }) => runs);
  for (const run of kept) expect(run.usage?.peakMemoryBytes).toBeGreaterThan(1_000_000);
  expect(kept.map((run) => run.shortPlace)).toEqual([
    true,
    true,
    true,
    false,
    false,
    false,
  ]);
});

test('a short run takes a free place before a raised project, three times at most for one long run', async () => {
  const stateRoot = await tempRoot('devkit-short-first-');
  const now = () => new Date(BEGAN);
  const probe = { probeOwner: probeWhere(() => true), readProcessIdentity: identity };
  const known: RunExpectation = {
    usualMs: 60_000,
    short: true,
    whyLong: null,
    resourcePlace: false,
    deliveries: [],
  };
  const short = { places: 0 };
  const node = { stateRoot, now, ...probe };
  const wait = (label: string, pid: number, expected = known) =>
    enterRunQueue({ ...node, label, pid, expected, waitSeconds: 7_200 });
  const ask = (label: string, waitId: string, options = {}) =>
    admitRun({ ...node, concurrentRuns: 1, label, waitId, ...options });
  const gate = await wait('gate', 9_001, {
    usualMs: 1_800_000,
    short: false,
    whyLong: '3 of the last 3 runs of this command took over 3 min',
    resourcePlace: false,
    deliveries: [],
  });
  for (let run = 0; run < SHORT_RUNS_BEFORE_LONG; run += 1) {
    const lint = await wait('lint', 9_002 + run);
    expect(await ask('gate', gate.waitId)).toMatchObject({
      reason: 'run-admission-queued',
      detail: expect.stringContaining('"lint"'),
    });
    const place = granted(await ask('lint', lint.waitId, { short }));
    expect(place.shortPlace).toBe(false);
    await lint.leave();
    await place.release();
  }
  expect((await readRunExpected(stateRoot, gate.waitId))?.passed).toBe(3);
  const fourth = await wait('lint', 9_010);
  expect(await ask('lint', fourth.waitId, { short })).toMatchObject({
    detail: expect.stringContaining('"gate"'),
  });
  granted(await ask('gate', gate.waitId));
  await gate.leave();
  expect(await readRunExpected(stateRoot, gate.waitId)).toBeNull();
});

test('the queue counts a run that outlasted the short place as the admission does', () => {
  const minute = 60_000;
  const holder = (label: string, elapsedMs: number, shortPlace: boolean) => ({
    id: '00000000-0000-4000-8000-000000000000',
    label,
    pid: 1234,
    project: null,
    admittedAt: new Date(BEGAN - elapsedMs).toISOString(),
    memoryMb: 512,
    scope: null,
    launchedBy: null,
    kind: 'test',
    initiator: null,
    actor: null,
    outOfTurn: null,
    raised: null,
    shortPlace,
    usualMs: 30_000,
    task: null,
  });
  const lines = (elapsedMs: number) =>
    renderNodeQueue(
      NodeQueueSnapshotSchema.parse({
        status: 'ok',
        observedAt: new Date(BEGAN).toISOString(),
        concurrentRuns: 1,
        shortPlaces: 1,
        holders: [holder('check', elapsedMs, true)],
        waiters: [],
        raises: [],
      }),
    );
  expect(lines(3 * minute)[0]).toBe('run places: 0 of 1 held');
  expect(lines(3 * minute)[1]).toEndWith(', in the short place');
  expect(lines(3 * minute + 1)[0]).toBe('run places: 1 of 1 held');
  expect(lines(3 * minute + 1)[1]).toEndWith(
    ', counted as a long one: it outlasted the 3 min of the short place',
  );

  const waitsOf = (
    holders: { usualMs: number; elapsedMs: number; shortPlace: boolean }[],
    short: boolean,
  ) =>
    estimateRunWaits({
      concurrentRuns: 1,
      shortPlaces: 1,
      holders,
      waiters: [{ usualMs: minute, short }],
    });
  const outlasted = { usualMs: 10 * minute, elapsedMs: 4 * minute, shortPlace: true };
  const ordinary = { usualMs: 9 * minute, elapsedMs: 0, shortPlace: false };
  /* The long run waits for it; a short one goes beside it, unless the node is over its number. */
  expect(waitsOf([outlasted], false)).toEqual([6 * minute]);
  expect(waitsOf([outlasted], true)).toEqual([0]);
  expect(waitsOf([ordinary, outlasted], true)).toEqual([6 * minute]);
  /* The control: inside the limit it holds no ordinary place. */
  expect(waitsOf([{ ...outlasted, elapsedMs: 2 * minute }], false)).toEqual([0]);
});

test('a run that outlasts the short place is counted as a long one, and never adds to the load', async () => {
  const stateRoot = await tempRoot('devkit-short-outlasted-');
  let seconds = 0;
  const now = () => new Date(BEGAN + seconds * 1_000);
  const probe = { probeOwner: probeWhere(() => true), readProcessIdentity: identity };
  const short = { places: 1 };
  const ask = (label: string, options = {}) =>
    admitRun({ stateRoot, concurrentRuns: 2, label, now, ...probe, ...options });
  const first = granted(await ask('gate'));
  const second = granted(await ask('check'));
  const pretender = granted(await ask('pretender', { short }));
  expect(pretender.shortPlace).toBe(true);
  seconds = SHORT_RUN_SECONDS + 1;
  /* Three run on a node of two: the short place stays closed, and the next free one is not given. */
  expect(await ask('lint', { short })).toMatchObject({
    detail: expect.stringContaining('the short place is held by "pretender"'),
  });
  await first.release();
  expect(await ask('ordinary')).toMatchObject({ reason: 'run-admission-full' });
  /* Back to two, one of them the pretender: the short ones have their place again. */
  const lint = granted(await ask('lint', { short }));
  expect(lint.shortPlace).toBe(true);
  await second.release();
  expect(granted(await ask('ordinary')).shortPlace).toBe(false);
});
