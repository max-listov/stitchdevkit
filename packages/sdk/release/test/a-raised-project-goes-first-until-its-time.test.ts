import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { Actor } from '../../src/actor.ts';
import { type NodeRunWait, standInNodeLine } from '../src/node/run-line.ts';
import {
  NodeRunRaiseResultSchema,
  runNodeRunQueueCli,
} from '../src/node/run-queue-cli.ts';
import { admitRun, type RunAdmissionOutcome } from '../src/run/admission.ts';
import { enterRunQueue, readRunWaiters } from '../src/run/admission-queue.ts';
import { runQueueFile } from '../src/run/admission-registry.ts';
import { NodeQueueSnapshotSchema, readNodeQueue } from '../src/run/node-queue.ts';
import { RUN_WAITER_AGING_SECONDS } from '../src/run/run-line-order.ts';
import { lowerRuns, raiseRuns } from '../src/run/run-raise-command.ts';
import { runRaisesFile } from '../src/run/run-raises.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/*
 * `run-priorities.json` moves nobody who waits already and yields to a run that waited half an hour,
 * so an owner who said «this first» had the queue file edited by hand. A raise is that word as a
 * command: it covers those who wait and those who come, passes aged runs, and ends by itself.
 */

const tempRoot = temporaryRoots();
const HUMAN: Actor = { kind: 'human', name: 'Owner' };
const AGENT: Actor = {
  kind: 'agent',
  harness: 'Harness',
  model: null,
  address: 'node:session',
  title: null,
};
const BEGAN = Date.parse('2026-01-01T00:00:00Z');
const at = (seconds: number) => () => new Date(BEGAN + seconds * 1_000);

async function identity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

async function node() {
  const stateRoot = await tempRoot('devkit-run-raise-');
  const gone = new Set<number>();
  const probe = {
    probeOwner: probeWhere((pid) => !gone.has(pid)),
    readProcessIdentity: identity,
  };
  let pid = 9_000;
  const wait = async (project: string, seconds: number, priority = 0) => {
    pid += 1;
    const entry = await enterRunQueue({
      stateRoot,
      label: `${project}-gate`,
      waitSeconds: 600,
      pid,
      project,
      priority,
      now: at(seconds),
      ...probe,
    });
    return { ...entry, pid };
  };
  const admit = (seconds: number, waitId?: string) =>
    admitRun({
      stateRoot,
      concurrentRuns: 1,
      label: 'asks',
      ...(waitId === undefined ? {} : { waitId }),
      now: at(seconds),
      ...probe,
    });
  const line = async (seconds: number) =>
    (await readRunWaiters(stateRoot, { ...probe, now: at(seconds) })).map(
      (waiter) => waiter.project,
    );
  const raise = (
    target: { project: string } | { run: string },
    seconds: number,
    lasts = 3_600,
  ) =>
    raiseRuns({
      stateRoot,
      target,
      seconds: lasts,
      reason: 'the owner needs it now',
      source: null,
      actor: HUMAN,
      now: at(seconds),
      ...probe,
    });
  return { stateRoot, gone, probe, wait, admit, line, raise };
}

const FilePrioritiesSchema = z.object({
  waiters: z.array(z.strictObject({ project: z.string(), priority: z.number() }).loose()),
});

/** The priorities as an older DevKit reads them: the queue file and nothing else. */
async function filePriorities(stateRoot: string): Promise<Record<string, number>> {
  const { waiters } = FilePrioritiesSchema.parse(
    JSON.parse(await readFile(runQueueFile(stateRoot), 'utf8')),
  );
  return Object.fromEntries(waiters.map((waiter) => [waiter.project, waiter.priority]));
}

const refusal = (outcome: RunAdmissionOutcome) =>
  outcome.status === 'refused' ? outcome : null;

describe('a raised project', () => {
  test('passes from the last place to the first, before a run that has aged, and gets the next place', async () => {
    const { stateRoot, wait, admit, line, raise } = await node();
    const old = await wait('library', 0);
    await wait('site', 10, 50);
    const product = await wait('product', 20);
    const now = RUN_WAITER_AGING_SECONDS + 5;
    /* The aged run is first; the raise puts the last one before it. */
    expect(refusal(await admit(now))?.detail).toContain('"library-gate"');
    expect((await line(now)).at(-1)).toBe('product');
    const { runs } = await raise({ project: 'product' }, now);
    expect(runs).toEqual([product.waitId]);
    expect(await line(now)).toEqual(['product', 'library', 'site']);
    expect(await filePriorities(stateRoot)).toEqual({
      product: 200,
      library: 100,
      site: 50,
    });

    const passed = refusal(await admit(now + 1, old.waitId));
    expect(passed?.detail).toContain(
      'raised by Owner until 2026-01-01T01:30:05.000Z: the owner needs it now',
    );
    expect((await admit(now + 1, product.waitId)).status).toBe('admitted');
  });

  test('takes in the runs that come while it lasts, and after it a new run and a waiting one stand in the ordinary order', async () => {
    const { stateRoot, wait, admit, line, raise } = await node();
    await wait('library', 0);
    await raise({ project: 'product' }, 1, 60);
    await wait('product', 2, 7);
    expect(await line(3)).toEqual(['product', 'library']);

    /* Before anyone wrote it down, a reader already sees the raise over. */
    expect(await line(62)).toEqual(['product', 'library']);
    await wait('site', 62, 7);
    expect(await filePriorities(stateRoot)).toEqual({ product: 7, site: 7, library: 0 });
    await wait('product', 63);
    expect(await line(64)).toEqual(['product', 'site', 'library', 'product']);
    expect(refusal(await admit(64))?.behindRaised).toBe(false);
    expect(JSON.parse(await readFile(runRaisesFile(stateRoot), 'utf8'))).toMatchObject({
      raises: [],
      lifted: [],
    });
  });

  test('is lowered before its time, and raising it again takes the new time', async () => {
    const { stateRoot, probe, wait, line, raise } = await node();
    await wait('library', 0);
    const product = await wait('product', 1);
    await raise({ project: 'product' }, 2, 60);
    await raise({ project: 'product' }, 3, 600);
    expect(await line(100)).toEqual(['product', 'library']);
    const lowered = await lowerRuns({
      stateRoot,
      target: { project: 'product' },
      now: at(101),
      ...probe,
    });
    expect(lowered).toMatchObject({
      raise: { until: at(101)().toISOString() },
      runs: [product.waitId],
    });
    expect(await line(102)).toEqual(['library', 'product']);
    await expect(
      lowerRuns({ stateRoot, target: { project: 'product' }, now: at(103), ...probe }),
    ).rejects.toThrow('run-raise-target-not-found: product is not raised');
  });
});

describe('one raised run', () => {
  test('stands before a raised project, by its PID or its id, and nothing else of its project moves', async () => {
    const { stateRoot, wait, line, raise, probe } = await node();
    await wait('product', 0);
    await wait('site', 1);
    const named = await wait('site', 2);
    await raise({ project: 'product' }, 3);
    await raise({ run: String(named.pid) }, 4);
    const waiters = await readRunWaiters(stateRoot, { ...probe, now: at(5) });
    expect(waiters.map((waiter) => [waiter.pid, waiter.priority])).toEqual([
      [named.pid, 300],
      [9_001, 200],
      [9_002, 0],
    ]);
    expect((await raise({ run: named.waitId.slice(0, 13) }, 6)).runs).toEqual([
      named.waitId,
    ]);
    expect(await line(7)).toEqual(['site', 'product', 'site']);
    await expect(raise({ run: '4242' }, 8)).rejects.toThrow(
      'run-raise-target-not-found: no waiting run is 4242',
    );
  });

  test('goes with its run, and a holder says whom it was raised by until it gives the place back', async () => {
    const { stateRoot, wait, admit, raise, probe } = await node();
    await writeNodeSettings(stateRoot, { 'queue-folder': stateRoot, places: 1 });
    const profileFile = path.join(stateRoot, 'profile.json');
    const snapshot = async (seconds: number) => {
      const queue = NodeQueueSnapshotSchema.parse(
        await readNodeQueue({ profileFile, now: at(seconds), ...probe }),
      );
      if (queue.status !== 'ok') throw new Error(JSON.stringify(queue));
      return queue;
    };
    const run = await wait('site', 0);
    await raise({ run: run.waitId }, 1);
    expect((await snapshot(2)).waiters).toMatchObject([
      { waitId: run.waitId, raised: { reason: 'the owner needs it now', actor: HUMAN } },
    ]);
    const held = await admit(3, run.waitId);
    if (held.status !== 'admitted') throw new Error(JSON.stringify(held));
    await run.leave();
    expect((await snapshot(4)).holders).toMatchObject([
      { raised: { target: { kind: 'run', waitId: run.waitId } } },
    ]);
    await held.release();
    await admit(5);
    expect(JSON.parse(await readFile(runRaisesFile(stateRoot), 'utf8'))).toMatchObject({
      raises: [],
      lifted: [],
    });
  });

  test('keeps the priority it had when a place is given and taken back for want of memory', async () => {
    const { stateRoot, wait, admit, raise } = await node();
    const run = await wait('site', 0, 5);
    await raise({ run: run.waitId }, 1, 60);
    const held = await admit(2, run.waitId);
    if (held.status !== 'admitted') throw new Error(JSON.stringify(held));
    await held.release();
    await wait('library', 3);
    expect(await filePriorities(stateRoot)).toEqual({ site: 300, library: 0 });
    await wait('product', 62);
    expect(await filePriorities(stateRoot)).toMatchObject({ site: 5 });
  });
});

describe('the wait of the others', () => {
  const stand = async (input: {
    behindRaised: (asked: number) => boolean;
    seconds: number;
  }) => {
    let clock = 0;
    let asked = 0;
    const said: string[] = [];
    const extended: number[] = [];
    const written: number[] = [];
    const wait: NodeRunWait = {
      seconds: input.seconds,
      now: () => clock,
      pause: async (ms) => {
        clock += Math.max(ms, 1);
      },
      extended: (ms) => extended.push(ms),
    };
    const refused = await standInNodeLine<string>({
      label: 'library-gate',
      wait,
      report: (line) => said.push(line),
      ask: async () => {
        asked += 1;
        return {
          status: 'busy',
          message: 'held',
          behindRaised: input.behindRaised(asked),
        };
      },
      enter: async () => ({
        waitId: 'id',
        leave: async () => {},
        extend: async (seconds) => {
          written.push(seconds);
        },
      }),
      refuse: (_last, waited) => waited ?? 'at once',
      giveBack: async () => {},
    });
    return { refused, clock, extended, written, said };
  };

  test('is not spent on standing behind raised runs, and the line says the longer wait', async () => {
    /* 24 asks 5 s apart stand behind a raised run: two minutes that are not of the 60 s. */
    const { refused, clock, extended, written, said } = await stand({
      seconds: 60,
      behindRaised: (asked) => asked <= 24,
    });
    expect(clock).toBe(180_000);
    expect(refused).toBe('Waited 180 s of 180 s for the place.');
    expect(extended.reduce((total, ms) => total + ms, 0)).toBe(120_000);
    expect(written).toEqual([120, 180]);
    expect(said[0]).toContain(
      '0 s of 60 s (60 s of its own; the time behind raised runs is added): held',
    );
  });

  test('is its own limit when nobody was raised, and a run that does not wait is refused at once', async () => {
    expect(await stand({ seconds: 60, behindRaised: () => false })).toMatchObject({
      refused: 'Waited 60 s of 60 s for the place.',
      extended: [],
      written: [],
    });
    expect(await stand({ seconds: 0, behindRaised: () => true })).toMatchObject({
      refused: 'at once',
      clock: 0,
    });
  });

  test('is told by the admission: behind a raised waiter or holder, and not to the raised run itself', async () => {
    const { wait, admit, raise } = await node();
    const library = await wait('library', 0);
    const product = await wait('product', 1);
    expect(refusal(await admit(2, product.waitId))?.behindRaised).toBe(false);
    await raise({ project: 'product' }, 3);
    expect(refusal(await admit(4, library.waitId))?.behindRaised).toBe(true);
    const held = await admit(5, product.waitId);
    await product.leave();
    const full = refusal(await admit(6, library.waitId));
    expect([full?.reason, full?.behindRaised]).toEqual(['run-admission-full', true]);
    if (held.status === 'admitted') await held.release();
    expect((await admit(7, library.waitId)).status).toBe('admitted');
  });
});

describe('devkit queue', () => {
  const machine = async () => {
    const stateRoot = await tempRoot('devkit-run-raise-cli-');
    await writeNodeSettings(stateRoot, { 'queue-folder': stateRoot, places: 1 });
    const run = async (...args: string[]) => {
      const lines: string[] = [];
      const code = await runNodeRunQueueCli({
        args,
        profileFile: path.join(stateRoot, 'profile.json'),
        write: (line) => lines.push(line),
        env: {},
      });
      return { code, text: lines.join('\n') };
    };
    return { stateRoot, run };
  };

  test('raises a project nobody waits for yet, shows it with its reason, and lowers it', async () => {
    const { run } = await machine();
    const by = ['--actor', 'human:Owner', '--source', 'message 12'];
    const raised = await run(
      ...['raise', '--project', 'product', '--for', '1h30m', '--reason', 'release today'],
      ...by,
      '--json',
    );
    const result = NodeRunRaiseResultSchema.parse(JSON.parse(raised.text));
    expect(result).toMatchObject({ action: 'raised', runs: [], raise: { actor: HUMAN } });
    expect(Date.parse(result.raise.until) - Date.parse(result.raise.raisedAt)).toBe(
      5_400_000,
    );
    expect((await run()).text).toContain(
      `raised project product, raised by Owner on the word in message 12 until ${result.raise.until}: release today`,
    );
    expect((await run('lower', '--project', 'product')).text).toContain(
      'product stands in the ordinary order again',
    );
    expect((await run('show', '--json')).text).toContain('"raises":[]');
  });

  test('refuses an agent that names nobody, a raise without a reason or a time, and an endless one', async () => {
    const { run } = await machine();
    const project = ['raise', '--project', 'product'];
    const actor = ['--actor', JSON.stringify(AGENT)];
    await expect(
      run(...project, '--for', '1h', '--reason', 'now', ...actor),
    ).rejects.toThrow('run-raise-source-required');
    await expect(run(...project, '--for', '1h')).rejects.toThrow('--reason');
    await expect(run(...project, '--reason', 'now')).rejects.toThrow('--for');
    await expect(run(...project, '--for', '3d', '--reason', 'now')).rejects.toThrow(
      '--for 3d is not a time from 1s to 24h',
    );
    await expect(
      run(...project, '--run', '1', '--for', '1h', '--reason', 'now'),
    ).rejects.toThrow('name one of --project and --run');
  });

  test('refuses a file of raises that does not parse by its name', async () => {
    const { stateRoot, run } = await machine();
    await writeFile(runRaisesFile(stateRoot), '{');
    expect(await run('show')).toMatchObject({
      code: 1,
      text: expect.stringContaining('run-raises.json is not run-raises/v1'),
    });
  });
});
