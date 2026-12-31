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
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { admissionWaitsOut } from '../src/node/run-line.ts';
import { renderNodeQueue } from '../src/node/run-queue-cli.ts';
import { admitRun, type RunAdmissionOutcome } from '../src/run/admission.ts';
import { changeRunRaises, enterRunQueue } from '../src/run/admission-queue.ts';
import { NodeQueueSnapshotSchema } from '../src/run/node-queue.ts';
import { isLightRun } from '../src/run/resource-place.ts';
import { NOTHING_EXPECTED } from '../src/run/run-expected.ts';
import { RUN_WAITER_AGING_SECONDS } from '../src/run/run-line-order.ts';
import { stageRunQueue, writeNodeSettings } from './fixtures/node-settings.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/*
 * A machine of eighteen processors had two places, and two checks that looked at a hidden screen held both
 * at two thirds of a processor each. Every compiler and test of the other projects waited behind them.
 */

const tempRoot = temporaryRoots();
const RUN_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');
const QUEUE_CLI = path.resolve(import.meta.dir, '../src/node/run-queue-cli.ts');
const BEGAN = Date.parse('2026-01-01T00:00:00Z');

function ran(processors: number | null, given: Partial<RunTime> = {}): RunTime {
  const durationMs = given.durationMs ?? 60_000;
  return RunTimeSchema.parse({
    schema: 'run-time/v1',
    id: crypto.randomUUID(),
    label: 'app-check',
    project: 'app-alpha',
    kind: 'test',
    status: 'passed',
    startedAt: new Date(BEGAN).toISOString(),
    finishedAt: new Date(BEGAN + durationMs).toISOString(),
    durationMs,
    failedStep: null,
    steps: [],
    command: 'check',
    usage: {
      cpuMs: processors === null ? null : Math.round(processors * durationMs),
      peakMemoryBytes: null,
    },
    ...given,
  });
}

test('a run is light when most of its last measured runs took no more than one processor', () => {
  expect(isLightRun([ran(0.65)], 'check')).toBe(true);
  expect(isLightRun([ran(1)], 'check')).toBe(true);
  expect(isLightRun([ran(1.7)], 'check')).toBe(false);
  expect(isLightRun([], 'check')).toBe(false);
  expect(isLightRun([ran(0.6), ran(2)], 'check')).toBe(false);
  expect(isLightRun([ran(0.6), ran(2), ran(0.6)], 'check')).toBe(true);
  /* A check that is red all day did its work too; one stopped from outside or at once did not. */
  expect(isLightRun([ran(0.6, { status: 'failed' })], 'check')).toBe(true);
  expect(isLightRun([ran(0.1, { status: 'aborted' })], 'check')).toBe(false);
  expect(isLightRun([ran(0.1, { durationMs: 9_999 })], 'check')).toBe(false);
  expect(isLightRun([ran(null)], 'check')).toBe(false);
  /* A new command is known by its label, and its own runs count before those. */
  const label = [ran(0.5), ran(0.5), ran(0.5)];
  expect(isLightRun(label, 'check /tmp/2')).toBe(true);
  expect(isLightRun(label, undefined)).toBe(true);
  expect(isLightRun(label.slice(1), 'check /tmp/2')).toBe(false);
  expect(isLightRun([...label, ran(3, { command: 'build' })], 'build')).toBe(false);
  /* A build that starts a simulator is measured without it. */
  expect(isLightRun([ran(0.6)], 'check', 'build')).toBe(false);
  expect(isLightRun([ran(0.6)], 'check', 'acceptance')).toBe(true);
  /* Runs before the last ten say nothing. */
  const last = Array.from({ length: 10 }, () => ran(2));
  expect(
    isLightRun([...Array.from({ length: 30 }, () => ran(0.5)), ...last], 'check'),
  ).toBe(false);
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

const LIGHT = { ...NOTHING_EXPECTED, resourcePlace: true };
const SCREEN = { needs: ['screen'], expected: LIGHT };

async function node(concurrentRuns: number) {
  const stateRoot = await tempRoot('devkit-resource-place-');
  const clock = { seconds: 0 };
  const now = () => new Date(BEGAN + clock.seconds * 1_000);
  const probe = {
    stateRoot,
    now,
    probeOwner: probeWhere(() => true),
    readProcessIdentity: identity,
  };
  type Asked = Partial<Parameters<typeof admitRun>[0]>;
  let pid = 9_000;
  return {
    clock,
    probe,
    ask: (label: string, options: Asked = {}) =>
      admitRun({ concurrentRuns, label, ...probe, ...options }),
    wait: (label: string, options: Partial<Parameters<typeof enterRunQueue>[0]> = {}) => {
      pid += 1;
      const known = { expected: NOTHING_EXPECTED, waitSeconds: 7_200 };
      return enterRunQueue({ label, pid, ...known, ...probe, ...options });
    },
  };
}

describe('the place of a resource', () => {
  test('a light run starts beside full places, and takes no ordinary one', async () => {
    const { ask } = await node(2);
    const screen = granted(await ask('app-check', SCREEN));
    expect(screen).toMatchObject({ resourcePlace: true, shortPlace: false });
    const first = granted(await ask('gate'));
    const second = granted(await ask('suite'));
    expect(second).toMatchObject({ resourcePlace: false, held: 3, limit: 2 });
    expect(await ask('lint')).toMatchObject({ reason: 'run-admission-full' });
    /* The resource itself is still for one run at a time. */
    expect(await ask('app-look', SCREEN)).toMatchObject({
      reason: 'run-admission-resource-busy',
    });
    await screen.release();
    expect(await ask('lint')).toMatchObject({ reason: 'run-admission-full' });
    granted(await ask('app-look', SCREEN));
    /* A phone is another resource, and another place. */
    granted(await ask('phone-check', { ...SCREEN, needs: ['phone'] }));
    /* A build that needs the screen and the processors waits for both. */
    await first.release();
    expect(await ask('film', { needs: ['screen'] })).toMatchObject({
      reason: 'run-admission-resource-busy',
    });
    granted(await ask('lint'));
  });

  test('nobody waits behind a light run, and light runs go in their order', async () => {
    const { ask, wait, clock } = await node(1);
    const early = await wait('early', SCREEN);
    clock.seconds = 1;
    const late = await wait('late', SCREEN);
    /* The control: a run that waits for an ordinary place is waited for. */
    const place = granted(await ask('gate'));
    await place.release();
    const other = await wait('other');
    expect(await ask('gate')).toMatchObject({ reason: 'run-admission-queued' });
    await other.leave();
    const refused = await ask('late', { ...SCREEN, waitId: late.waitId });
    expect(refused).toMatchObject({
      reason: 'run-admission-queued',
      detail: expect.stringContaining('resource "screen" goes first to PID'),
      waitsOn: { resource: 'screen', holders: [{ label: 'early' }] },
    });
    expect(await ask('newcomer', SCREEN)).toMatchObject({
      reason: 'run-admission-queued',
    });
    const got = granted(await ask('early', { ...SCREEN, waitId: early.waitId }));
    await early.leave();
    await got.release();
    granted(await ask('late', { ...SCREEN, waitId: late.waitId }));
  });

  test('it passes a run that waits for an ordinary place too, for half an hour or until that is raised', async () => {
    const { ask, wait, clock, probe } = await node(1);
    granted(await ask('gate'));
    const film = await wait('film', { needs: ['screen'], project: 'studio' });
    clock.seconds = 1;
    const look = await wait('look', SCREEN);
    const asLook = { ...SCREEN, waitId: look.waitId };
    await granted(await ask('look', asLook)).release();
    clock.seconds = RUN_WAITER_AGING_SECONDS;
    expect(await ask('look', asLook)).toMatchObject({
      detail: expect.stringContaining('"film"'),
    });
    clock.seconds = 2;
    await film.leave();
    const again = await wait('film', { needs: ['screen'], project: 'studio' });
    await granted(await ask('look', asLook)).release();
    await changeRunRaises(probe, (_, raises) => ({
      ...raises,
      raises: [
        {
          id: crypto.randomUUID(),
          target: { kind: 'project', project: 'studio' },
          reason: 'first today',
          source: null,
          actor: null,
          raisedAt: new Date(BEGAN).toISOString(),
          until: new Date(BEGAN + 3_600_000).toISOString(),
        },
      ],
    }));
    expect(await ask('look', asLook)).toMatchObject({
      detail: expect.stringContaining('"film"'),
    });
    await again.leave();
    granted(await ask('look', asLook));
  });
});

test('a free place an earlier DevKit does not see goes to the next one, for half an hour', async () => {
  const { ask, wait, clock, probe } = await node(1);
  const screen = granted(await ask('look', SCREEN));
  const old = await wait('old');
  /* What a DevKit without places of resources writes. */
  const record = path.join(probe.stateRoot, 'run-places', `expected-${old.waitId}.json`);
  const { resourcePlace, ...earlier } = await Bun.file(record).json();
  expect(resourcePlace).toBe(false);
  clock.seconds = 1;
  const next = await wait('next');
  const asNext = { waitId: next.waitId };
  /* The control: the same run of this version sees the place, and is waited for. */
  expect(await ask('next', asNext)).toMatchObject({ reason: 'run-admission-queued' });
  await Bun.write(record, JSON.stringify(earlier));
  const short = { places: 0, whyOrdinary: null };
  await granted(await ask('next', { ...asNext, short })).release();
  /* A run counted past it leaves its record as it was. */
  expect(await Bun.file(record).json()).toEqual({ ...earlier, passed: 1 });
  await granted(await ask('next', asNext)).release();
  clock.seconds = RUN_WAITER_AGING_SECONDS;
  expect(await ask('next', asNext)).toMatchObject({ reason: 'run-admission-queued' });
  /* Without a light run it sees the place itself. */
  clock.seconds = 2;
  await screen.release();
  expect(await ask('next', asNext)).toMatchObject({ reason: 'run-admission-queued' });
});

describe('a machine that has more to do than it can', () => {
  const machineBusy = async () => 'the machine is overloaded';

  test('no run starts beside another one, in whatever place, and one alone does', async () => {
    const { ask } = await node(3);
    const busy = { machineBusy };
    const alone = granted(await ask('gate', busy));
    const refused = await ask('suite', busy);
    expect(refused).toMatchObject({
      reason: 'run-admission-machine-busy',
      detail: expect.stringContaining('the machine is overloaded'),
      waitsOn: { holders: [{ label: 'gate' }] },
    });
    expect(admissionWaitsOut(refused.status === 'refused' ? refused.reason : '')).toBe(
      true,
    );
    expect(await ask('look', { ...SCREEN, ...busy })).toMatchObject({
      reason: 'run-admission-machine-busy',
    });
    /* A word of a person is not weighed against the load. */
    const word = { words: 'now, out of turn', source: 'message 1' };
    await granted(await ask('urgent', { ...busy, outOfTurn: { word } })).release();
    await alone.release();
    granted(await ask('suite', busy));
    granted(await ask('look', { ...SCREEN, machineBusy: async () => null }));
  });

  test('then the ordinary places and those of the resources take turns by the wait', async () => {
    const { ask, wait, clock } = await node(1);
    const look = await wait('look', SCREEN);
    clock.seconds = 1;
    const gate = await wait('gate');
    clock.seconds = 2;
    const asGate = { waitId: gate.waitId, machineBusy };
    const asLook = { ...SCREEN, waitId: look.waitId, machineBusy };
    expect(await ask('gate', asGate)).toMatchObject({
      reason: 'run-admission-machine-busy',
      waitsOn: { holders: [{ label: 'look' }] },
    });
    /* The control: on a machine with time to spare both start. */
    const free = granted(await ask('gate', { ...asGate, machineBusy: async () => null }));
    await free.release();
    const first = granted(await ask('look', asLook));
    await look.leave();
    await first.release();
    clock.seconds = 3;
    const later = await wait('look', SCREEN);
    expect(await ask('look', { ...asLook, waitId: later.waitId })).toMatchObject({
      waitsOn: { holders: [{ label: 'gate' }] },
    });
    granted(await ask('gate', asGate));
  });
});

test('devkit run gives it to a command it knows, and the queue and the history say so', async () => {
  const nodeRoot = await tempRoot('devkit-resource-place-node-');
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
  const bun = process.execPath;
  const command = (label: string, script: string, flags: string[] = []) => [
    ...['--no-env-file', RUN_CLI, '--label', label, '--kind', 'test'],
    ...['--project', 'app-alpha', '--memory-mb', '1', '--no-wait', ...flags],
    ...['--', bun, '-e', script],
  ];
  const end = (args: string[]) =>
    runProcess([bun, ...args], nodeRoot, { environment: env });
  const queue = async () => {
    const said = await end(['--no-env-file', QUEUE_CLI, 'show', '--json']);
    const read = NodeQueueSnapshotSchema.parse(JSON.parse(said.stdout));
    if (read.status !== 'ok') throw new Error(said.stdout);
    return read;
  };
  /* The shortest run that says what a run takes: a shorter one is not measured. */
  const look = 'setTimeout(() => {}, 10_500)';
  const screen = ['--needs', 'screen'];
  const measured = await end(command('look', look, screen));
  expect(measured.exitCode, measured.stderr).toBe(0);

  const gate = command('gate', 'setInterval(() => {}, 1_000)');
  const long = spawnUnderTest([bun, ...gate], {
    cwd: nodeRoot,
    env,
    stdout: 'ignore',
    stderr: 'ignore',
  });
  try {
    await until(async () => (await queue()).holders.length === 1, 45_000);
    /* The same command without the resource waits for an ordinary place, or the short one. */
    const looking = end(command('look', look, screen));
    await until(async () => (await queue()).holders.length === 2, 45_000);
    const read = await queue();
    expect(
      read.holders.map(({ label, resourcePlace }) => [label, resourcePlace]),
    ).toEqual([
      ['gate', undefined],
      ['look', true],
    ]);
    const lines = renderNodeQueue(read);
    expect(lines[0]).toBe('run places: 1 of 1 held');
    expect(lines[3]).toEndWith('holds screen, in the place of its resource');
    const looked = await looking;
    expect(looked.exitCode, looked.stderr).toBe(0);
    expect(looked.stderr).toContain('this run in the place of its resource');
    expect((await end(command('suite', look))).exitCode).toBe(75);
    /* The same command that is said to be heavy waits for an ordinary place, though its resource is free. */
    const heavy = await end(command('look', look, [...screen, '--heavy']));
    expect(heavy.stderr).toContain('run-admission-full');
    expect(heavy.exitCode).toBe(75);
    /* With a place free it is the load that holds the next run back, and only by the setting. */
    const { profileFile } = hostAppsPlatformPaths({ targetRoot: nodeRoot });
    const settings = path.dirname(profileFile);
    await writeNodeSettings(settings, { places: 2, 'load-limit': 0.000_01 });
    const held = await end(command('suite', '0'));
    expect(held.stderr).toContain(
      'run-admission-machine-busy: the machine is overloaded',
    );
    expect(held.exitCode).toBe(75);
    await writeNodeSettings(settings, { 'load-limit': 0 });
    expect((await end(command('suite', '0'))).exitCode).toBe(0);
  } finally {
    long.kill('SIGTERM');
    await long.exited;
  }
  const history = await end([
    ...['--no-env-file', RUN_CLI, 'history', '--label', 'look'],
    ...['--project', 'app-alpha', '--json'],
  ]);
  const { histories } = z
    .object({ histories: z.array(z.object({ runs: z.array(RunTimeSchema) })) })
    .parse(JSON.parse(history.stdout));
  expect(histories.flatMap(({ runs }) => runs).map((run) => run.resourcePlace)).toEqual([
    true,
    undefined,
  ]);
});
