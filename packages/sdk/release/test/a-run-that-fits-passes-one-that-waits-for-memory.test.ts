import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { runProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../../src/run-progress-contract.ts';
import { renderNodeQueue } from '../src/node/run-queue-cli.ts';
import { admitRun, type RunAdmissionOutcome } from '../src/run/admission.ts';
import { changeRunRaises, enterRunQueue } from '../src/run/admission-queue.ts';
import { NodeQueueSnapshotSchema } from '../src/run/node-queue.ts';
import {
  NOTHING_EXPECTED,
  readRunExpected,
  writeRunExpected,
} from '../src/run/run-expected.ts';
import { RUN_WAITER_AGING_SECONDS } from '../src/run/run-line-order.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/*
 * A run that asked for 45 GB on a machine with 25 free stood first for 36 minutes. Both ordinary places were empty,
 * runs in the place of their resource followed one another beside them, and 33 runs waited behind it.
 */

const tempRoot = temporaryRoots();
const BEGAN = Date.parse('2026-01-01T00:00:00Z');
const GIB = 1_024 ** 3;
const RUN_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');
const QUEUE_CLI = path.resolve(import.meta.dir, '../src/node/run-queue-cli.ts');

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

type Asked = Partial<Parameters<typeof admitRun>[0]>;
type Waited = Partial<Parameters<typeof enterRunQueue>[0]>;

/** A machine with 25 GiB free; what a run needs is given in GiB. */
async function machine(concurrentRuns = 2) {
  const stateRoot = await tempRoot('devkit-memory-turn-');
  const state = { seconds: 0, free: 25, measured: 0 };
  const probe = {
    stateRoot,
    now: () => new Date(BEGAN + state.seconds * 1_000),
    probeOwner: probeWhere(() => true),
    readProcessIdentity: identity,
  };
  let pid = 9_000;
  const ask = (label: string, needs: number, options: Asked = {}) =>
    admitRun({
      concurrentRuns,
      label,
      needsFree: {
        bytes: needs * GIB,
        from: 'what --memory-mb says',
        available: async () => {
          state.measured += 1;
          return state.free * GIB;
        },
      },
      ...probe,
      ...options,
    });
  return {
    state,
    probe,
    ask,
    /** A run in the line, by what it needs. */
    wait: async (label: string, needs: number, options: Waited & Asked = {}) => {
      pid += 1;
      const { waitId, leave } = await enterRunQueue({
        ...{ label, pid, waitSeconds: 7_200, expected: NOTHING_EXPECTED },
        ...probe,
        /* Each a moment after the one before it, so the line has one order. */
        now: () => new Date(BEGAN + state.seconds * 1_000 + pid - 9_000),
        ...options,
      });
      return {
        waitId,
        ask: (more: Asked = {}) => ask(label, needs, { waitId, ...options, ...more }),
        leave,
      };
    },
  };
}

const LIGHT = { ...NOTHING_EXPECTED, resourcePlace: true };
const onScreen = (screen: string) => ({ needs: [screen], expected: LIGHT });
const QUEUED = { status: 'refused', reason: 'run-admission-queued' };
const SHORT_OF_MEMORY = { status: 'refused', reason: 'run-admission-machine-busy' };

describe('a run whose memory is not free', () => {
  test('is passed by the runs that fit, and has its turn as soon as its memory is free', async () => {
    const { state, ask, wait } = await machine();
    const look = granted(await ask('look', 1, onScreen('screen')));
    const large = await wait('large', 42);
    state.seconds = 1;
    const small = await wait('small', 4);
    const other = await wait('other', 30);
    const last = await wait('last', 4);
    /* Nobody knows yet that it does not fit, so it is its turn. */
    expect(await small.ask()).toMatchObject(QUEUED);
    expect(await large.ask()).toMatchObject({
      ...SHORT_OF_MEMORY,
      detail: expect.stringMatching(
        /it needs 42\.0 GiB, and 25\.0 GiB is free\. The number is what --memory-mb says\. Runs that fit go before it until 2026-01-01T00:30:01/,
      ),
    });
    const passed = granted(await small.ask());
    await small.leave();
    expect(passed).toMatchObject({ shortPlace: false, resourcePlace: false });
    /* The next one does not fit either, and does not hold the line in its turn. */
    expect(await last.ask()).toMatchObject(QUEUED);
    expect(await other.ask()).toMatchObject(SHORT_OF_MEMORY);
    state.free = 60;
    /* It fits now, so the others stand behind it again. */
    expect(await last.ask()).toMatchObject(QUEUED);
    granted(await large.ask());
    await look.release();
  });

  test('is not passed for ever: after half an hour nobody starts before it', async () => {
    const { state, ask, wait } = await machine();
    let look = granted(await ask('look', 1, onScreen('screen')));
    const large = await wait('large', 42);
    expect(await large.ask()).toMatchObject(SHORT_OF_MEMORY);
    /* Short work without a break: the machine is never empty and never has the memory. */
    for (
      state.seconds = 60;
      state.seconds < RUN_WAITER_AGING_SECONDS;
      state.seconds += 60
    ) {
      const small = await wait('small', 4);
      const works = granted(await small.ask());
      await small.leave();
      await look.release();
      look = granted(await ask('look', 1, onScreen('screen')));
      await works.release();
      expect(await large.ask()).toMatchObject(SHORT_OF_MEMORY);
    }
    state.seconds = RUN_WAITER_AGING_SECONDS;
    const small = await wait('small', 4);
    const short = await wait('short', 1, {
      expected: { ...NOTHING_EXPECTED, short: true, usualMs: 1_000 },
      short: { places: 1, whyOrdinary: null },
    });
    const waitedFor = {
      ...QUEUED,
      detail: expect.stringContaining('it is its turn: no other run starts before it'),
      waitsOn: { holders: [{ label: 'large' }] },
    };
    expect(await small.ask()).toMatchObject(waitedFor);
    expect(await short.ask()).toMatchObject(waitedFor);
    expect(await ask('phone', 1, onScreen('phone'))).toMatchObject(waitedFor);
    expect(await large.ask()).toMatchObject({
      ...SHORT_OF_MEMORY,
      detail: expect.stringContaining('No other run starts before it now'),
    });
    /* The last run that works ends, and it starts whatever memory is free. */
    await look.release();
    expect(await small.ask()).toMatchObject(waitedFor);
    const works = granted(await large.ask());
    await large.leave();
    /* A short run goes before the others in the ordinary order. */
    await short.leave();
    granted(await small.ask());
    await works.release();
  });

  test('is not passed when a person raised it, and one raised before it still starts', async () => {
    const { ask, wait, probe } = await machine();
    granted(await ask('look', 1, onScreen('screen')));
    const small = await wait('small', 4);
    const large = await wait('large', 42);
    await changeRunRaises(probe, (_, raises) => ({
      ...raises,
      raises: [
        {
          id: crypto.randomUUID(),
          target: { kind: 'run', waitId: large.waitId, label: 'large' },
          reason: 'the person waits for it',
          source: null,
          actor: null,
          raisedAt: new Date(BEGAN).toISOString(),
          until: new Date(BEGAN + 3_600_000).toISOString(),
        },
      ],
    }));
    expect(await large.ask()).toMatchObject({
      ...SHORT_OF_MEMORY,
      detail: expect.stringContaining('No other run starts before it now'),
    });
    expect(await small.ask()).toMatchObject(QUEUED);
    expect(await ask('phone', 1, onScreen('phone'))).toMatchObject(QUEUED);
    /* A word to start out of turn is not weighed against it. */
    const word = { words: 'now, out of turn', source: 'message 1' };
    granted(await ask('urgent', 4, { outOfTurn: { word } }));
  });

  test('that takes the place of its resource leaves it to the runs that fit, and gets it in the end', async () => {
    const { state, ask, wait } = await machine();
    const gate = granted(await ask('gate', 1));
    const large = await wait('large', 42, onScreen('phone'));
    expect(await large.ask()).toMatchObject(SHORT_OF_MEMORY);
    state.seconds = 1;
    const small = await wait('small', 1, onScreen('phone'));
    const works = granted(await small.ask());
    await small.leave();
    await works.release();
    state.seconds = RUN_WAITER_AGING_SECONDS;
    /* A build that needs the phone too has waited as long: neither waits for the other. */
    const build = await wait('build', 1, { needs: ['phone'] });
    expect(await build.ask()).toMatchObject(QUEUED);
    await gate.release();
    expect(await build.ask()).toMatchObject(QUEUED);
    granted(await large.ask());
  });

  test('starts at once when no other run works, and waits for nobody whose memory was not measured', async () => {
    const { ask, wait } = await machine();
    const look = granted(await ask('look', 1, onScreen('screen')));
    const large = await wait('large', 42);
    expect(await large.ask()).toMatchObject(SHORT_OF_MEMORY);
    const small = await wait('small', 4);
    const unmeasured = {
      needsFree: { bytes: 42 * GIB, from: 'a test', available: async () => null },
    };
    expect(await small.ask(unmeasured)).toMatchObject(QUEUED);
    await look.release();
    expect(await small.ask()).toMatchObject(QUEUED);
    granted(await large.ask());
  });

  test('keeps the time it was passed when the same check is started again', async () => {
    const { state, probe, ask, wait } = await machine();
    granted(await ask('look', 1, onScreen('screen')));
    const first = await wait('large', 42, { repeatKey: 'same' });
    await first.ask();
    state.seconds = 600;
    const again = await wait('large', 42, { repeatKey: 'same' });
    expect((await readRunExpected(probe.stateRoot, again.waitId))?.shortOfMemory).toEqual(
      { since: new Date(BEGAN).toISOString(), bytes: 42 * GIB },
    );
  });
});

test('a run of an earlier DevKit waits behind it by its own rules, so the place goes to the next one', async () => {
  const { probe, ask, wait } = await machine();
  granted(await ask('look', 1, onScreen('screen')));
  const large = await wait('large', 42);
  await large.ask();
  const earlier = await wait('earlier', 4);
  const small = await wait('small', 4);
  /* The control: a run of this version is before the small one. */
  expect(await small.ask()).toMatchObject(QUEUED);
  await writeRunExpected(probe.stateRoot, earlier.waitId, {
    ...NOTHING_EXPECTED,
    knowsNoMemoryTurn: true,
  });
  granted(await small.ask());
});

test('the memory is measured only for a run that could start by it', async () => {
  const { state, ask, wait } = await machine();
  granted(await ask('look', 1, onScreen('screen')));
  const large = await wait('large', 42);
  await large.ask();
  const small = await wait('small', 4);
  const others = await Promise.all(['a', 'b', 'c'].map((name) => wait(name, 4)));
  state.measured = 0;
  for (const other of others) expect(await other.ask()).toMatchObject(QUEUED);
  expect(state.measured).toBe(0);
  granted(await small.ask());
  expect(state.measured).toBeGreaterThan(0);
});

test('devkit run says what it waits for and where the number is from, and the queue shows it', async () => {
  const nodeRoot = await tempRoot('devkit-memory-turn-node-');
  await stageRunQueue(nodeRoot, 2);
  const env = Object.fromEntries(
    Object.entries({
      ...Bun.env,
      [NODE_ROOT_ENVIRONMENT]: nodeRoot,
      [NODE_RUN_ENVIRONMENT]: undefined,
      [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
      [RUN_PROGRESS_ENVIRONMENT]: undefined,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const bun = process.execPath;
  const command = (
    label: string,
    memoryMb: number,
    script: string,
    wait = 120,
  ): [string, ...string[]] => [
    bun,
    ...['--no-env-file', RUN_CLI, '--label', label, '--kind', 'test'],
    ...[
      '--project',
      'app-alpha',
      '--memory-mb',
      String(memoryMb),
      '--wait',
      String(wait),
    ],
    ...['--', bun, '-e', script],
  ];
  const queue = async () => {
    const said = await runProcess(
      [bun, '--no-env-file', QUEUE_CLI, 'show', '--json'],
      nodeRoot,
      { environment: env },
    );
    const read = NodeQueueSnapshotSchema.parse(JSON.parse(said.stdout));
    if (read.status !== 'ok') throw new Error(said.stdout);
    return read;
  };
  const start = (argv: string[]) =>
    spawnUnderTest(argv, { cwd: nodeRoot, env, stdout: 'ignore', stderr: 'ignore' });
  const works = start(command('works', 1, 'setInterval(() => {}, 1_000)'));
  try {
    await until(async () => (await queue()).holders.length === 1, 45_000);
    const large = start(command('large', 9_999_999, ''));
    try {
      await until(
        async () => (await queue()).waiters[0]?.waitsForMemory !== undefined,
        45_000,
      );
      const read = await queue();
      const [waiter] = read.waiters;
      expect(waiter).toMatchObject({
        label: 'large',
        expectedWaitMs: null,
        waitsForMemory: { bytes: 9_999_999 * 1_024 ** 2 },
      });
      expect(renderNodeQueue(read).at(-1)).toEndWith(
        `, waits for 9765.6 GiB of free memory: runs that fit go before it until ${waiter?.waitsForMemory?.until}`,
      );
      const small = await runProcess(command('small', 1, ''), nodeRoot, {
        environment: env,
      });
      expect(small.exitCode, small.stderr).toBe(0);
      expect(large.exitCode).toBeNull();
      /* One that has to wait for its turn hears of its memory at once, and not when it is next. */
      const later = start(command('later', 1, 'setInterval(() => {}, 1_000)'));
      try {
        await until(async () => (await queue()).holders.length === 2, 45_000);
        const told = await runProcess(command('huge', 9_999_999, '', 1), nodeRoot, {
          environment: env,
        });
        expect(told.exitCode).toBe(75);
        expect(told.stderr).toMatch(
          /run-admission-full: .* Then it starts beside the others when its memory fits: it needs 9765\.6 GiB, and .* GiB is free\. The number is what --memory-mb says/,
        );
      } finally {
        later.kill('SIGTERM');
        await later.exited;
      }
    } finally {
      large.kill('SIGTERM');
      await large.exited;
    }
  } finally {
    works.kill('SIGTERM');
    await works.exited;
  }
});
