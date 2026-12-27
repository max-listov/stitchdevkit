import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { spawnUnderTest, streamText } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../../src/run-progress-contract.ts';
import { readNodeRunPriority } from '../src/node/run-priorities.ts';
import { runNodeSettingsCli } from '../src/node/settings/cli.ts';
import { admitRun } from '../src/run/admission.ts';
import { enterRunQueue, readRunWaiters } from '../src/run/admission-queue.ts';
import { stageRunQueue, writeNodeSettings } from './fixtures/node-settings.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/*
 * The line was written down and read only to be shown: a free place went to whichever waiter asked
 * first after it was given back. Now the place goes to the first living waiter — the higher
 * priority first, then the one that began to wait earlier — and anyone else is told who is first.
 */

const tempRoot = temporaryRoots();
const RUN_PLACE_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');

async function identity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

async function nodeWithLine(alive: Set<number>) {
  const root = await tempRoot('devkit-run-order-');
  const probe = {
    probeOwner: probeWhere((pid) => alive.has(pid)),
    readProcessIdentity: identity,
  };
  const wait = (
    label: string,
    pid: number,
    at: string,
    extra: { project?: string; priority?: number } = {},
  ) =>
    enterRunQueue({
      stateRoot: root,
      label,
      waitSeconds: 600,
      pid,
      now: () => new Date(at),
      ...extra,
      ...probe,
    });
  const admit = (label: string, waitId?: string) =>
    admitRun({
      stateRoot: root,
      concurrentRuns: 1,
      label,
      ...(waitId === undefined ? {} : { waitId }),
      /* Ten minutes after the earliest wait below began: nobody has stood long enough to age. */
      now: () => new Date('2026-11-28T00:10:00Z'),
      ...probe,
    });
  return { root, probe, wait, admit };
}

describe('a free place goes to the first in line', () => {
  test('the project the node puts first passes an earlier waiter, and a newcomer passes nobody', async () => {
    const alive = new Set([process.pid, 7_001, 7_002]);
    const node = await nodeWithLine(alive);
    const devkit = await node.wait('devkit-gates', 7_001, '2026-11-28T00:00:00Z', {
      project: 'stitchdevkit',
    });
    const chat = await node.wait('app-alpha-gate', 7_002, '2026-11-28T00:05:00Z', {
      project: 'app-alpha',
      priority: 10,
    });
    expect((await readRunWaiters(node.root, node.probe)).map((w) => w.label)).toEqual([
      'app-alpha-gate',
      'devkit-gates',
    ]);

    const newcomer = await node.admit('stitchkit-tests');
    expect(newcomer.status).toBe('refused');
    if (newcomer.status === 'refused') {
      expect(newcomer.reason).toBe('run-admission-queued');
      expect(newcomer.detail).toContain('"app-alpha-gate" of app-alpha');
      expect(newcomer.detail).toContain('2 run(s) wait before this one');
    }
    const second = await node.admit('devkit-gates', devkit.waitId);
    expect(second.status === 'refused' && second.detail).toContain(
      'this run is number 2 of 2',
    );

    const first = await node.admit('app-alpha-gate', chat.waitId);
    expect(first.status).toBe('admitted');
    await chat.leave();
    /* The place is held now: the next in line is refused for the holder, not for the line. */
    const held = await node.admit('devkit-gates', devkit.waitId);
    expect(held.status === 'refused' && held.reason).toBe('run-admission-full');

    if (first.status === 'admitted') await first.release();
    expect((await node.admit('devkit-gates', devkit.waitId)).status).toBe('admitted');
  });

  test('of one priority, the earlier wait goes first, and a waiter whose process died is passed', async () => {
    const alive = new Set([process.pid, 7_101, 7_102]);
    const node = await nodeWithLine(alive);
    const early = await node.wait('early', 7_101, '2026-11-28T01:00:00Z');
    const late = await node.wait('late', 7_102, '2026-11-28T01:00:30Z');
    expect((await node.admit('late', late.waitId)).status).toBe('refused');
    alive.delete(7_101);
    expect((await node.admit('late', late.waitId)).status).toBe('admitted');
    await early.leave();
  });
});

describe('the node names the projects that go first', () => {
  test('a project the setting names has its priority, any other has 0, and an unreadable value is refused by name', async () => {
    const root = await tempRoot('devkit-run-priorities-');
    expect(readNodeRunPriority('app-alpha', root)).toBe(0);
    await writeNodeSettings(root, { priorities: { 'app-alpha': 10 } });
    expect(readNodeRunPriority('app-alpha', root)).toBe(10);
    expect(readNodeRunPriority('stitchdevkit', root)).toBe(0);
    expect(readNodeRunPriority(null, root)).toBe(0);
    await writeNodeSettings(root, { priorities: { 'app-alpha': 'first' } });
    expect(() => readNodeRunPriority('app-alpha', root)).toThrow(
      'node-settings-unreadable',
    );
  });

  test('what devkit settings writes is what a waiting run is ordered by', async () => {
    const nodeRoot = await tempRoot('devkit-run-priorities-account-');
    const account = await stageRunQueue(nodeRoot, 1);
    const said: string[] = [];
    expect(
      await runNodeSettingsCli({
        args: ['priorities', 'app-alpha', '90', '--why', 'its release is today'],
        targetRoot: nodeRoot,
        stdout: (text) => said.push(text),
        stderr: (text) => said.push(text),
      }),
    ).toBe(0);
    expect(said.join('')).toContain('priorities app-alpha: not set → 90');

    const held = await admitRun({
      stateRoot: account,
      concurrentRuns: 1,
      label: 'holds',
    });
    if (held.status !== 'admitted') throw new Error(JSON.stringify(held));
    const waiting = ['library', 'app-alpha'].map((project) =>
      spawnUnderTest(
        [
          ...[process.execPath, '--no-env-file', RUN_PLACE_CLI],
          ...['--label', `${project}-gate`, '--kind', 'gate', '--project', project],
          ...['--wait', '60', '--'],
          ...[process.execPath, '-e', ''],
        ],
        {
          cwd: nodeRoot,
          env: Object.fromEntries(
            Object.entries({
              ...Bun.env,
              [NODE_ROOT_ENVIRONMENT]: nodeRoot,
              [NODE_RUN_ENVIRONMENT]: undefined,
              [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
              [RUN_PROGRESS_ENVIRONMENT]: undefined,
            }).filter((entry): entry is [string, string] => entry[1] !== undefined),
          ),
          stdout: 'pipe',
          stderr: 'pipe',
        },
      ),
    );
    try {
      await until(async () => {
        /* One that ended took no place in the line, and says why. */
        for (const child of waiting)
          if (child.exitCode !== null) throw new Error(await streamText(child.stderr));
        return (await readRunWaiters(account)).length === 2;
      }, 45_000);
      expect(
        (await readRunWaiters(account)).map(({ project, priority }) => [
          project,
          priority,
        ]),
      ).toEqual([
        ['app-alpha', 90],
        ['library', 0],
      ]);
    } finally {
      await held.release();
      for (const child of waiting) child.kill('SIGTERM');
      await Promise.all(waiting.map((child) => child.exited));
    }
  });
});
