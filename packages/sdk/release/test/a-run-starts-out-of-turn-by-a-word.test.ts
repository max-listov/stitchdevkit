import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { z } from 'zod';
import {
  runProcess,
  spawnUnderTest,
  streamText,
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
import { RunTimeSchema } from '../../src/run-times.ts';
import { admissionWaitsOut } from '../src/node/run-line.ts';
import { parseRunArguments } from '../src/node/run-place-args.ts';
import { admitRun, type RunAdmissionOutcome } from '../src/run/admission.ts';
import { runMemoryRefusal } from '../src/run/admission-memory.ts';
import { enterRunQueue, readRunWaiters } from '../src/run/admission-queue.ts';
import { readRunAdmissions } from '../src/run/admission-registry.ts';
import type { RunBudget } from '../src/run/envelope-contract.ts';
import { NodeQueueSnapshotSchema } from '../src/run/node-queue.ts';
import { RUN_WAITER_AGING_SECONDS } from '../src/run/run-line-order.ts';
import { usedWordsFile, WORD_OF_A_JOB_SECONDS } from '../src/run/run-out-of-turn.ts';
import { measureCgroupUse } from '../src/system/cgroup-memory.ts';
import { stageRunQueue } from './fixtures/node-settings.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/*
 * A word starts a run beside the holders, keeps the memory check, and is written where everyone reads
 * it. It names a job: the build a person asked for is followed by its check, and a red run by its
 * repeat, so one word starts them all, for its project and for its time.
 */

const tempRoot = temporaryRoots();
const RUN_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');
const QUEUE_CLI = path.resolve(import.meta.dir, '../src/node/run-queue-cli.ts');
const OWNER: Actor = { kind: 'human', name: 'Owner' };
const BEGAN = Date.parse('2026-01-01T00:00:00Z');
const at = (seconds: number) => () => new Date(BEGAN + seconds * 1_000);
const word = (source: string) => ({ words: 'now, once, out of turn', source });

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

/** A node of two places, both held. */
async function fullNode() {
  const stateRoot = await tempRoot('devkit-out-of-turn-');
  const probe = { probeOwner: probeWhere(() => true), readProcessIdentity: identity };
  const ask = (
    label: string,
    options: Partial<Parameters<typeof admitRun>[0]> & { at?: number } = {},
  ) =>
    admitRun({
      stateRoot,
      concurrentRuns: 2,
      label,
      actor: OWNER,
      now: at(options.at ?? 0),
      ...probe,
      ...options,
    });
  const wait = (project: string, seconds: number, source?: string) =>
    enterRunQueue({
      stateRoot,
      label: `${project}-gate`,
      project,
      waitSeconds: 7_200,
      now: at(seconds),
      pid: 9_000 + seconds,
      ...(source === undefined ? {} : { outOfTurn: word(source) }),
      ...probe,
    });
  const held = [granted(await ask('first')), granted(await ask('second'))];
  const holders = async () =>
    (await readRunAdmissions(stateRoot)).admissions.map(({ label }) => label).sort();
  return { stateRoot, probe, ask, wait, held, holders };
}

describe('a run asked for out of turn', () => {
  test('starts beside the holders and before the line; the next word waits, first in the line', async () => {
    const node = await fullNode();
    const aged = await node.wait('library', 0);
    const now = RUN_WAITER_AGING_SECONDS + 5;
    expect(await node.ask('ordinary', { at: now })).toMatchObject({
      reason: 'run-admission-full',
    });

    const urgent = granted(
      await node.ask('urgent', { at: now, outOfTurn: { word: word('message 1') } }),
    );
    expect(urgent).toMatchObject({ held: 3, limit: 2 });
    expect(await node.holders()).toEqual(['first', 'second', 'urgent']);

    /* One above the limit and no more. */
    const second = { word: word('message 2') };
    const refused = await node.ask('second-urgent', { at: now, outOfTurn: second });
    expect(refused).toMatchObject({ reason: 'run-admission-full' });
    expect(admissionWaitsOut(refused.status === 'refused' ? refused.reason : '')).toBe(
      true,
    );
    const waiting = await node.wait('product', now, 'message 2');
    const line = await readRunWaiters(node.stateRoot, { ...node.probe, now: at(now) });
    expect(line.map(({ project }) => project)).toEqual(['product', 'library']);

    /* A holder that ends gives back the place above the limit first, not one to the line. */
    await node.held[0]?.release();
    expect(
      await node.ask('library-gate', { at: now, waitId: aged.waitId }),
    ).toMatchObject({ reason: 'run-admission-full', behindRaised: true });
    const { waitId } = waiting;
    granted(await node.ask('second-urgent', { at: now, waitId, outOfTurn: second }));
    expect(await node.holders()).toEqual(['second', 'second-urgent', 'urgent']);
  });

  test('one word starts every run of the job, one at a time, for its project and its time', async () => {
    const node = await fullNode();
    const job = { project: 'product', outOfTurn: { word: word('message 1') } };
    const until = new Date(BEGAN + WORD_OF_A_JOB_SECONDS * 1_000).toISOString();
    const build = granted(await node.ask('build', job));
    expect(build.outOfTurn).toEqual({ ...word('message 1'), until });

    const beside = await node.ask('check', { ...job, at: 60 });
    expect(beside).toMatchObject({ reason: 'run-out-of-turn-busy' });
    expect(admissionWaitsOut(beside.status === 'refused' ? beside.reason : '')).toBe(
      true,
    );
    await build.release();
    /* The time runs from the first run, whatever comes after it. */
    const check = granted(await node.ask('check', { ...job, at: 60 }));
    expect(check.outOfTurn?.until).toBe(until);
    await check.release();
    await granted(await node.ask('check', { ...job, at: 120 })).release();

    for (const [asked, reason] of [
      [{ ...job, project: 'library' }, 'run-out-of-turn-other-project'],
      [{ ...job, project: null }, 'run-out-of-turn-other-project'],
      [{ ...job, at: WORD_OF_A_JOB_SECONDS }, 'run-out-of-turn-expired'],
      [
        { ...job, outOfTurn: { word: { ...word('message 1'), once: true as const } } },
        'run-out-of-turn-spent',
      ],
    ] as const) {
      const refused = await node.ask('other', asked);
      expect(refused).toMatchObject({ status: 'refused', reason });
      expect(admissionWaitsOut(reason)).toBe(false);
    }
  });

  test('a run that waits for another one of its word does not hold back the line', async () => {
    const node = await fullNode();
    const job = { project: 'product', outOfTurn: { word: word('message 1') } };
    granted(await node.ask('build', job));
    const next = await node.wait('product', 1, 'message 1');
    const other = await node.wait('library', 2);
    for (const holder of node.held) await holder.release();
    expect(await node.ask('product-gate', { ...job, waitId: next.waitId })).toMatchObject(
      { reason: 'run-out-of-turn-busy' },
    );
    granted(await node.ask('library-gate', { waitId: other.waitId }));
  });

  test('a word of one run gives one run, and a place whose run never began gives it back', async () => {
    const node = await fullNode();
    const outOfTurn = { word: { ...word('message 1'), once: true as const } };
    const place = granted(await node.ask('urgent', { outOfTurn }));
    await place.release({ unstarted: true });
    await granted(await node.ask('urgent', { outOfTurn })).release();
    for (const holder of node.held) await holder.release();

    /* The node is empty and the word is still spent: it is not the place that is missing. */
    const again = await node.ask('urgent-again', { outOfTurn });
    expect(again).toMatchObject({
      reason: 'run-out-of-turn-spent',
      detail: expect.stringContaining('"urgent"'),
    });
    expect(admissionWaitsOut(again.status === 'refused' ? again.reason : '')).toBe(false);
    granted(await node.ask('other', { outOfTurn: { word: word('message 2') } }));
  });

  test('short of memory it does not start, and its word stays good', async () => {
    const node = await fullNode();
    let available = 1_000;
    const outOfTurn = {
      word: word('message 1'),
      memory: { bytes: 2_000, measureAvailableBytes: async () => available },
    };
    expect(await node.ask('urgent', { outOfTurn })).toMatchObject({
      reason: 'run-workload-headroom-insufficient',
      detail: expect.stringContaining('available=1000 B; requested=2000 B'),
    });
    expect(await node.holders()).toEqual(['first', 'second']);
    available = 2_000;
    granted(await node.ask('urgent', { outOfTurn }));
  });

  test('a broken file of words stops the run that names one and nobody else', async () => {
    const node = await fullNode();
    await node.held[0]?.release();
    await writeFile(usedWordsFile(node.stateRoot), '{');
    await expect(
      node.ask('urgent', { outOfTurn: { word: word('message 1') } }),
    ).rejects.toThrow('run-out-of-turn-unreadable');
    granted(await node.ask('ordinary'));
  });
});

test('the budget of a holder counts without the part it uses already', async () => {
  const budget: RunBudget = { memoryMb: 100, cpuPercent: 100, scratchMb: 8 };
  const mib = 1_024 * 1_024;
  const asked = (usedBytes: number | null) =>
    runMemoryRefusal({
      request: budget,
      availableBytes: 130 * mib,
      held: [{ budget, usedBytes }],
    });
  expect(asked(70 * mib)).toBeNull();
  expect(asked(69 * mib)).toMatchObject({
    reason: 'run-workload-headroom-insufficient',
  });
  expect(asked(null)).toMatchObject({
    detail: expect.stringContaining('held=104857600'),
  });

  const root = await tempRoot('cgroup-use-');
  await mkdir(path.join(root, 'a.slice/b.scope'), { recursive: true });
  await writeFile(path.join(root, 'a.slice/b.scope/memory.current'), '1000\n');
  await writeFile(
    path.join(root, 'a.slice/b.scope/memory.stat'),
    'anon 600\ninactive_file 300\nactive_file 0\nfile_mapped 0\n',
  );
  expect(await measureCgroupUse('/a.slice/b.scope', root)).toBe(700);
  expect(await measureCgroupUse('/a.slice/gone.scope', root)).toBeNull();
});

test('without the words, or without where they were said, nothing starts', () => {
  const parse = (...flags: string[]) =>
    parseRunArguments(['--label', 'urgent', '--kind', 'build', ...flags, '--', 'true']);
  expect(() => parse('--out-of-turn', '--source', 'message 1')).toThrow(
    'run-out-of-turn-words-required',
  );
  expect(() => parse('--out-of-turn', ' ', '--source', 'message 1')).toThrow(
    'run-out-of-turn-words-required',
  );
  expect(() => parse('--source', 'message 1')).toThrow('run-out-of-turn-words-required');
  expect(() => parse('--out-of-turn', 'now, once')).toThrow(
    'run-out-of-turn-source-required',
  );
  expect(() => parse('--once')).toThrow('run-out-of-turn-words-required');
  const full = ['--out-of-turn', 'now, once', '--source', 'message 1'];
  expect(parse(...full).outOfTurn).toEqual({ words: 'now, once', source: 'message 1' });
  expect(parse(...full, '--once').outOfTurn?.once).toBe(true);
  expect(() => parse(...full, '--attempts', '2')).toThrow('--attempts does not apply');
  expect(() => parse(...full, '--observe-only')).toThrow('--observe-only does not apply');
});

test('devkit run starts it while both places are held, and the line and the history say by whose word', async () => {
  const nodeRoot = await tempRoot('devkit-out-of-turn-node-');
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
  const command = (label: string, flags: string[], script: string) => [
    ...[RUN_CLI, '--label', label, '--kind', 'build', '--project', 'app-alpha'],
    ...[...flags, '--', process.execPath, '-e', script],
  ];
  const start = (label: string, flags: string[] = []) =>
    spawnUnderTest(
      [
        process.execPath,
        '--no-env-file',
        ...command(label, flags, 'setInterval(() => {}, 1_000)'),
      ],
      {
        cwd: nodeRoot,
        env,
        stdout: 'ignore',
        stderr: 'pipe',
      },
    );
  const end = (...args: string[]) =>
    runProcess([process.execPath, '--no-env-file', ...args], nodeRoot, {
      environment: env,
    });
  const queue = async () => {
    const said = await end(QUEUE_CLI, 'show', '--json');
    const read = NodeQueueSnapshotSchema.parse(JSON.parse(said.stdout));
    if (read.status !== 'ok') throw new Error(said.stdout);
    return read;
  };
  const by = (source: string) => [
    ...['--out-of-turn', 'now, once, out of turn', '--source', source],
  ];
  const running = [start('first'), start('second')];
  const alive = () => running.every((child) => child.exitCode === null);
  try {
    await until(async () => (await queue()).holders.length === 2, 45_000);

    const unsized = await end(...command('urgent', by('message 1'), ''));
    expect(unsized.exitCode).toBe(75);
    expect(unsized.stderr).toContain('run-out-of-turn-memory-unknown');

    const urgent = start('urgent', [...by('message 1'), '--memory-mb', '1']);
    running.push(urgent);
    await until(async () => (await queue()).holders.length === 3, 45_000);
    const { concurrentRuns, holders } = await queue();
    expect(concurrentRuns).toBe(2);
    expect(holders.map(({ label, outOfTurn }) => [label, outOfTurn?.source])).toEqual([
      ['first', undefined],
      ['second', undefined],
      ['urgent', 'message 1'],
    ]);
    expect(alive()).toBe(true);
    urgent.kill('SIGTERM');
    await urgent.exited;
    running.pop();

    /* The same word starts the next run of the project, here one that fails, and its repeat. */
    const sized = [...by('message 1'), '--memory-mb', '1'];
    const red = await end(...command('check', sized, 'process.exit(3)'));
    expect(red.exitCode).toBe(3);
    expect((await end(...command('check', sized, ''))).exitCode).toBe(0);
    const once = await end(...command('check', [...sized, '--once'], ''));
    expect(once.exitCode).toBe(75);
    expect(once.stderr).toContain('run-out-of-turn-spent');

    /* More than any machine has: it stands first, and says what it waits for. */
    const ordinary = start('ordinary');
    running.push(ordinary);
    await until(async () => (await queue()).waiters.length === 1, 45_000);
    const huge = start('huge', [...by('message 2'), '--memory-mb', '9999999']);
    running.push(huge);
    await until(async () => (await queue()).waiters.length === 2, 45_000);
    expect(
      (await queue()).waiters.map(({ label, raised }) => [label, raised?.source]),
    ).toEqual([
      ['huge', 'message 2'],
      ['ordinary', undefined],
    ]);
    expect(alive()).toBe(true);
    huge.kill('SIGTERM');
    expect(await streamText(huge.stderr)).toContain('run-workload-headroom-insufficient');

    const history = await end(
      RUN_CLI,
      'history',
      '--label',
      'urgent',
      '--project',
      'app-alpha',
    );
    expect(history.stdout).toMatch(
      /out of turn on the word in message 1, good until \S+Z: now, once, out of turn/u,
    );
    const kept = await end(RUN_CLI, 'history', '--project', 'app-alpha', '--json');
    const { histories } = z
      .object({ histories: z.array(z.object({ runs: z.array(RunTimeSchema) })) })
      .parse(JSON.parse(kept.stdout));
    const words = histories.flatMap(({ runs }) => runs.map((run) => run.outOfTurn));
    expect(words.map((one) => one?.source)).toEqual([
      'message 1',
      'message 1',
      'message 1',
    ]);
    expect(new Set(words.map((one) => one?.until)).size).toBe(1);
  } finally {
    for (const child of running) child.kill('SIGTERM');
    await Promise.all(running.map((child) => child.exited));
  }
});
