import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  NODE_RUN_PRIORITIES_FILE,
  readNodeRunPriorities,
  runPriorityOf,
} from '../src/node/run-priorities.ts';
import { admitRun } from '../src/run/admission.ts';
import { enterRunQueue, readRunWaiters } from '../src/run/admission-queue.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/*
 * The line was written down and read only to be shown: a free place went to whichever waiter asked
 * first after it was given back. Now the place goes to the first living waiter — the higher
 * priority first, then the one that began to wait earlier — and anyone else is told who is first.
 */

const tempRoot = temporaryRoots();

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
  test('a project the file names has its priority, any other has 0, and a malformed file is refused by name', async () => {
    const root = await tempRoot('devkit-run-priorities-');
    const profileFile = path.join(root, 'node-profile.json');
    expect(await readNodeRunPriorities(profileFile)).toBeNull();
    await writeFile(
      path.join(root, NODE_RUN_PRIORITIES_FILE),
      JSON.stringify({
        schema: 'node-run-priorities/v1',
        projects: [
          { project: 'app-alpha', priority: 10, reason: 'its release is today' },
        ],
      }),
    );
    const priorities = await readNodeRunPriorities(profileFile);
    expect(runPriorityOf('app-alpha', priorities)).toBe(10);
    expect(runPriorityOf('stitchdevkit', priorities)).toBe(0);
    expect(runPriorityOf(null, priorities)).toBe(0);

    await writeFile(
      path.join(root, NODE_RUN_PRIORITIES_FILE),
      JSON.stringify({
        schema: 'node-run-priorities/v1',
        projects: [
          { project: 'app-alpha', priority: 10, reason: 'a' },
          { project: 'app-alpha', priority: 5, reason: 'b' },
        ],
      }),
    );
    await expect(readNodeRunPriorities(profileFile)).rejects.toThrow(
      'run-priorities-unreadable',
    );
  });
});
