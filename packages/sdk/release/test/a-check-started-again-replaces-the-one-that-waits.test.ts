import { expect, test } from 'bun:test';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import {
  collectProcess,
  runProcess,
  spawnUnderTest,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import type { Actor } from '../../src/actor.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../../src/run-progress-contract.ts';
import { admissionWaitsOut } from '../src/node/run-line.ts';
import { admitRun } from '../src/run/admission.ts';
import {
  changeRunRaises,
  enterRunQueue,
  readRunWaiters,
} from '../src/run/admission-queue.ts';
import { NodeQueueSnapshotSchema } from '../src/run/node-queue.ts';
import { repeatKeyOf } from '../src/run/run-supersede.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/*
 * A session that started its check again left the first one in the line, and the machine did the work twice:
 * 464 restarts within a minute in one day.
 */

const tempRoot = temporaryRoots();
const RUN_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');
const QUEUE_CLI = path.resolve(import.meta.dir, '../src/node/run-queue-cli.ts');
const BEGAN = Date.parse('2026-01-01T00:00:00Z');

const agent = (address: string | null): Actor => ({
  kind: 'agent',
  harness: 'agent-alpha',
  model: null,
  address,
  title: null,
});

test('two runs are one check when who asks, what runs and what it reads are the same', () => {
  const run = {
    actor: agent('session-1'),
    label: 'check',
    project: 'app-alpha',
    cwd: '/work/app',
    command: 'digest-1',
    needs: ['screen', 'phone'],
    deliveries: [],
    environment: { MODE: 'fast', SHLVL: '1', _: '/bin/a', OLDPWD: '/x' },
  };
  const key = repeatKeyOf(run);
  expect(key).not.toBeNull();
  expect(repeatKeyOf({ ...run, needs: ['phone', 'screen'] })).toBe(key);
  const { MODE } = run.environment;
  expect(repeatKeyOf({ ...run, environment: { MODE, SHLVL: '4' } })).toBe(key);
  const others: Partial<typeof run>[] = [
    { actor: agent('session-2') },
    { label: 'lint' },
    { project: 'app-beta' },
    { cwd: '/work/other' },
    { command: 'digest-2' },
    { needs: ['screen'] },
    { environment: { ...run.environment, MODE: 'full' } },
  ];
  for (const other of others) expect(repeatKeyOf({ ...run, ...other })).not.toBe(key);
  /* What is not known is never taken for the same. */
  expect(repeatKeyOf({ ...run, actor: agent(null) })).toBeNull();
  expect(repeatKeyOf({ ...run, actor: null })).toBeNull();
  expect(repeatKeyOf({ ...run, actor: { kind: 'unknown' } })).toBeNull();
  expect(repeatKeyOf({ ...run, cwd: null })).toBeNull();
  expect(repeatKeyOf({ ...run, command: undefined })).toBeNull();
});

async function identity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

async function node() {
  const stateRoot = await tempRoot('devkit-supersede-');
  const clock = { seconds: 0 };
  const probe = {
    stateRoot,
    now: () => new Date(BEGAN + clock.seconds * 1_000),
    probeOwner: probeWhere(() => true),
    readProcessIdentity: identity,
  };
  let pid = 9_000;
  return {
    clock,
    probe,
    ask: (label: string, waitId?: string) =>
      admitRun({
        concurrentRuns: 1,
        label,
        ...probe,
        ...(waitId === undefined ? {} : { waitId }),
      }),
    wait: (label: string, repeatKey?: string) => {
      pid += 1;
      return enterRunQueue({
        ...{ label, waitSeconds: 7_200, pid, ...probe },
        ...(repeatKey === undefined ? {} : { repeatKey }),
      });
    },
  };
}

test('the later run stands where the earlier one stood, and that one ends with the reason', async () => {
  const { ask, wait, clock, probe } = await node();
  const place = await ask('gate');
  const first = await wait('check', 'same');
  clock.seconds = 10;
  const other = await wait('lint', 'other');
  /* Two that came in one instant stand by their ids, which are random. */
  clock.seconds = 15;
  const unkeyed = await wait('check');
  clock.seconds = 20;
  const second = await wait('check', 'same');
  expect(first.replaced).toEqual([]);
  expect(second.replaced.map(({ waitId }) => waitId)).toEqual([first.waitId]);
  const line = await readRunWaiters(probe.stateRoot, probe);
  expect(line.map(({ waitId }) => waitId)).toEqual([
    second.waitId,
    other.waitId,
    unkeyed.waitId,
  ]);
  expect(line[0]?.waitingSince).toBe(new Date(BEGAN).toISOString());

  const ended = await ask('check', first.waitId);
  expect(ended).toMatchObject({
    status: 'refused',
    reason: 'run-superseded',
    detail: expect.stringContaining('PID 9004'),
  });
  expect(admissionWaitsOut('run-superseded')).toBe(false);
  await first.leave();
  if (place.status !== 'admitted') throw new Error(JSON.stringify(place));
  await place.release();
  expect(await ask('lint', other.waitId)).toMatchObject({
    reason: 'run-admission-queued',
  });
  const started = await ask('check', second.waitId);
  expect(started.status).toBe('admitted');
  await second.leave();

  /* It works now: a third start waits, and touches neither it nor the run without a key. */
  const third = await wait('check', 'same');
  expect(third.replaced).toEqual([]);
  expect(await readRunWaiters(probe.stateRoot, probe)).toHaveLength(3);
  await Promise.all([third.leave(), other.leave(), unkeyed.leave()]);
  const left = await readdir(path.join(probe.stateRoot, 'run-places'));
  expect(left.filter((name) => name.startsWith('repeat-'))).toEqual([]);
});

test('a run somebody raised by its own name keeps its place', async () => {
  const { wait, probe } = await node();
  const first = await wait('check', 'same');
  await changeRunRaises(probe, (_, raises) => ({
    ...raises,
    raises: [
      {
        id: crypto.randomUUID(),
        target: { kind: 'run', waitId: first.waitId, label: 'check' },
        reason: 'first today',
        source: null,
        actor: null,
        raisedAt: new Date(BEGAN).toISOString(),
        until: new Date(BEGAN + 3_600_000).toISOString(),
      },
    ],
  }));
  expect((await wait('check', 'same')).replaced).toEqual([]);
  expect(await readRunWaiters(probe.stateRoot, probe)).toHaveLength(2);
});

test('devkit run started twice by one session waits once', async () => {
  const nodeRoot = await tempRoot('devkit-supersede-node-');
  await stageRunQueue(nodeRoot, 1);
  const environment = (address: string) =>
    Object.fromEntries(
      Object.entries({
        ...Bun.env,
        [NODE_ROOT_ENVIRONMENT]: nodeRoot,
        [NODE_RUN_ENVIRONMENT]: undefined,
        [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
        [RUN_PROGRESS_ENVIRONMENT]: undefined,
        DEVKIT_ACTOR: `harness=agent-alpha,address=${address}`,
      }).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
  const start = (address: string, label: string, script: string) =>
    spawnUnderTest(
      [
        ...[process.execPath, '--no-env-file', RUN_CLI, '--label', label],
        ...['--kind', 'test', '--project', 'app-alpha', '--memory-mb', '1'],
        ...['--wait', '120', '--', process.execPath, '-e', script],
      ],
      { cwd: nodeRoot, env: environment(address), stdout: 'pipe', stderr: 'pipe' },
    );
  const waiting = async () => {
    const said = await runProcess(
      [process.execPath, '--no-env-file', QUEUE_CLI, 'show', '--json'],
      nodeRoot,
      { environment: environment('session-1') },
    );
    const read = NodeQueueSnapshotSchema.parse(JSON.parse(said.stdout));
    if (read.status !== 'ok') throw new Error(said.stdout);
    return read;
  };
  const long = start('session-9', 'gate', 'setInterval(() => {}, 1_000)');
  await until(async () => (await waiting()).holders.length === 1, 45_000);
  const first = start('session-1', 'check', '0');
  const firstEnd = collectProcess(first);
  await until(async () => (await waiting()).waiters.length === 1, 45_000);
  /* The control: another session's same command waits beside it. */
  const theirs = start('session-2', 'check', '0');
  const theirsEnd = collectProcess(theirs);
  await until(async () => (await waiting()).waiters.length === 2, 45_000);
  const second = start('session-1', 'check', '0');
  const secondEnd = collectProcess(second);
  const ended = await firstEnd;
  expect(ended.exitCode).toBe(75);
  expect(ended.stderr).toContain(
    `and that run (PID ${second.pid}) took this one's place`,
  );
  expect((await waiting()).waiters.map(({ pid }) => pid).sort()).toEqual(
    [second.pid, theirs.pid].sort(),
  );
  long.kill('SIGTERM');
  await long.exited;
  const [again, other] = await Promise.all([secondEnd, theirsEnd]);
  expect(again.exitCode, again.stderr).toBe(0);
  expect(`${again.stdout}${again.stderr}`).toContain(
    `this command waited already (PID ${first.pid}`,
  );
  expect(other.exitCode, other.stderr).toBe(0);
});
