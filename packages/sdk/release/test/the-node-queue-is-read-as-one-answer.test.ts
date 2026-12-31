import { describe, expect, test } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readNodeQueue } from 'stitchdevkit/release/run-observation';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { renderNodeQueue } from '../src/node/run-queue-cli.ts';
import { admitRun } from '../src/run/admission.ts';
import { enterRunQueue } from '../src/run/admission-queue.ts';
import { runAdmissionsFile, runQueueFile } from '../src/run/admission-registry.ts';
import { readRunCwd } from '../src/run/run-cwd.ts';
import { readRunPlaceRecord } from '../src/run/run-place-record.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/*
 * What a node display reads: who holds the node's place and who waits for it, in the order the
 * place is given in, from the package's own reader — one answer, where a node without a line and
 * a line that could not be read are different answers from an empty one.
 */

const tempRoot = temporaryRoots();

async function identity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

async function node(): Promise<{ profileFile: string; stateRoot: string }> {
  const stateRoot = await tempRoot('node-queue-state-');
  const profileFile = await stagedProfile({ ...baseProfile, stateRoot });
  await writeNodeSettings(path.dirname(profileFile), {
    'run-budget': { memoryMb: 512, cpuPercent: 50, scratchMb: 64 },
    places: 1,
  });
  return { profileFile, stateRoot };
}

describe('the node queue is read as one answer', () => {
  test('a holder whose lock the kernel keeps is alive, and its process is not asked', async () => {
    const { profileFile, stateRoot } = await node();
    const held = await admitRun({
      stateRoot,
      concurrentRuns: 1,
      label: 'app-alpha-check',
      place: { project: null, unit: 'devkit-run-0123456789ac.scope', manager: 'system' },
      holderLease: true,
    });
    expect(held.status).toBe('admitted');
    const holders = async (input = {}) => {
      const queue = await readNodeQueue({ profileFile, ...input });
      return queue.status === 'ok' ? queue.holders.map(({ label }) => label) : queue;
    };
    /* The record names another lifetime of this process: a reader that asked would call the holder gone. */
    const file = runAdmissionsFile(stateRoot);
    const registry = await Bun.file(file).text();
    await writeFile(file, registry.replace(/"startId": "\d+"/, '"startId": "1"'));
    expect(await holders()).toEqual(['app-alpha-check']);
    expect(await holders({ probeOwner: probeWhere(() => false) })).toEqual([]);
  });

  test('the holder and the waiters in the order the place goes to them', async () => {
    const { profileFile, stateRoot } = await node();
    const alive = new Set([process.pid, 8_001, 8_002]);
    const probe = {
      probeOwner: probeWhere((pid) => alive.has(pid)),
      readProcessIdentity: identity,
    };
    const held = await admitRun({
      stateRoot,
      concurrentRuns: 1,
      label: 'app-alpha-release',
      place: {
        project: 'app-alpha',
        unit: 'devkit-run-0123456789ab.scope',
        manager: 'system',
      },
      ...probe,
    });
    if (held.status !== 'admitted') throw new Error('the free place was refused');
    await enterRunQueue({
      stateRoot,
      label: 'devkit-gates',
      waitSeconds: 7_200,
      pid: 8_001,
      project: 'stitchdevkit',
      now: () => new Date('2026-11-28T00:00:00Z'),
      ...probe,
    });
    await enterRunQueue({
      stateRoot,
      label: 'app-alpha-gate',
      waitSeconds: 7_200,
      pid: 8_002,
      project: 'app-alpha',
      priority: 10,
      workload: { unit: 'devkit-run-fedcba987654.scope', manager: 'system' },
      now: () => new Date('2026-11-28T00:01:00Z'),
      ...probe,
    });
    const queue = await readNodeQueue({
      profileFile,
      now: () => new Date('2026-11-28T00:02:00Z'),
      ...probe,
    });
    expect(queue).toEqual({
      status: 'ok',
      observedAt: '2026-11-28T00:02:00.000Z',
      concurrentRuns: 1,
      shortPlaces: 1,
      batches: [],
      compressor: expect.any(Object),
      holders: [
        {
          id: held.admissionId,
          label: 'app-alpha-release',
          pid: process.pid,
          admittedAt: expect.any(String),
          memoryMb: null,
          project: 'app-alpha',
          cwd: null,
          scope: { unit: 'devkit-run-0123456789ab.scope', manager: 'system' },
          launchedBy: null,
          kind: null,
          task: null,
          initiator: null,
          actor: null,
          raised: null,
          shortPlace: false,
          usualMs: null,
          outOfTurn: null,
        },
      ],
      waiters: [
        {
          id: null,
          waitId: expect.any(String),
          position: 1,
          label: 'app-alpha-gate',
          pid: 8_002,
          project: 'app-alpha',
          cwd: null,
          priority: 10,
          waitingSince: '2026-11-28T00:01:00.000Z',
          waitSeconds: 7_200,
          scope: { unit: 'devkit-run-fedcba987654.scope', manager: 'system' },
          launchedBy: null,
          kind: null,
          task: null,
          initiator: null,
          actor: null,
          raised: null,
          short: false,
          whyLong: null,
          usualMs: null,
          expectedWaitMs: null,
          earlierDevkit: false,
        },
        {
          id: null,
          waitId: expect.any(String),
          position: 2,
          label: 'devkit-gates',
          pid: 8_001,
          project: 'stitchdevkit',
          cwd: null,
          priority: 0,
          waitingSince: '2026-11-28T00:00:00.000Z',
          waitSeconds: 7_200,
          scope: null,
          launchedBy: null,
          kind: null,
          task: null,
          initiator: null,
          actor: null,
          raised: null,
          short: false,
          whyLong: null,
          usualMs: null,
          expectedWaitMs: null,
          earlierDevkit: false,
        },
      ],
      raises: [],
    });
    alive.delete(8_002);
    const after = await readNodeQueue({ profileFile, ...probe });
    expect(
      after.status === 'ok' && after.waiters.map((w) => [w.position, w.label]),
    ).toEqual([[1, 'devkit-gates']]);
    expect(renderNodeQueue(after).join('\n')).not.toContain('earlier DevKit');
    /* An earlier DevKit writes no record of what is known of a run. */
    const waitId = after.status === 'ok' ? after.waiters[0]?.waitId : undefined;
    await rm(path.join(stateRoot, 'run-places', `expected-${waitId}.json`));
    expect(
      renderNodeQueue(await readNodeQueue({ profileFile, ...probe })).at(-1),
    ).toEndWith('waits up to 7200 s, by the rules of an earlier DevKit');
    await held.release();
    /* The record goes with the place it describes. */
    expect(await readRunPlaceRecord(stateRoot, held.admissionId)).toBeNull();
  });

  test('a place that records nobody is answered as such, and a reclaimed place takes its record with it', async () => {
    const { profileFile, stateRoot } = await node();
    const alive = new Set([process.pid, 8_003]);
    const probe = {
      probeOwner: probeWhere((pid) => alive.has(pid)),
      readProcessIdentity: identity,
    };
    const dead = await admitRun({
      stateRoot,
      concurrentRuns: 2,
      label: 'killed-gate',
      pid: 8_003,
      place: { project: 'p', unit: 'devkit-run-00000000000a.scope', manager: 'system' },
      ...probe,
    });
    if (dead.status !== 'admitted') throw new Error('the free place was refused');
    alive.delete(8_003);
    /* A DevKit that writes no record took this place: its owner is unknown, not guessed. */
    const older = await admitRun({
      stateRoot,
      concurrentRuns: 2,
      label: 'older-devkit-run',
      ...probe,
    });
    if (older.status !== 'admitted') throw new Error('the free place was refused');
    expect(await readRunPlaceRecord(stateRoot, dead.admissionId)).toBeNull();
    const queue = await readNodeQueue({ profileFile, ...probe });
    expect(queue.status === 'ok' && queue.holders).toEqual([
      {
        id: older.admissionId,
        label: 'older-devkit-run',
        pid: process.pid,
        admittedAt: expect.any(String),
        memoryMb: null,
        project: null,
        cwd: null,
        scope: null,
        launchedBy: null,
        kind: null,
        task: null,
        initiator: null,
        actor: null,
        raised: null,
        shortPlace: false,
        usualMs: null,
        outOfTurn: null,
      },
    ]);
    await older.release();
  });

  test('a node with no run policy has no line, and a registry that cannot be read is not an empty one', async () => {
    const bare = await stagedProfile({
      ...baseProfile,
      stateRoot: await tempRoot('node-queue-bare-'),
    });
    expect((await readNodeQueue({ profileFile: bare })).status).toBe('unmanaged');

    const { profileFile, stateRoot } = await node();
    await writeFile(runAdmissionsFile(stateRoot), '{ broken');
    expect(await readNodeQueue({ profileFile })).toMatchObject({
      status: 'unavailable',
      reason: 'registry-unreadable',
    });
  });

  test('persists cwd in run-places/cwd-<id>.json beside holders and waiters without modifying shared v1/v2 files, cleans up on exit, and fails closed on corrupt sidecars', async () => {
    const { profileFile, stateRoot } = await node();
    const alive = new Set([process.pid, 8_011]);
    const probe = {
      probeOwner: probeWhere((pid) => alive.has(pid)),
      readProcessIdentity: identity,
    };
    const holderDir = await tempRoot('node-queue-holder-cwd-');
    const waiterDir = await tempRoot('node-queue-waiter-cwd-');
    const held = await admitRun({
      stateRoot,
      concurrentRuns: 1,
      label: 'holder-with-cwd',
      project: 'app-alpha',
      cwd: holderDir,
      ...probe,
    });
    if (held.status !== 'admitted') throw new Error('expected holder admission');
    const waiting = await enterRunQueue({
      stateRoot,
      label: 'waiter-with-cwd',
      waitSeconds: 600,
      pid: 8_011,
      project: 'app-beta',
      cwd: waiterDir,
      now: () => new Date('2026-11-28T00:00:00Z'),
      ...probe,
    });

    /* Shared run-admissions/v2, run-queue/v1, and strict launcher/waiter sidecars carry no cwd key. */
    const rawAdmissions = await Bun.file(runAdmissionsFile(stateRoot)).json();
    const rawQueue = await Bun.file(runQueueFile(stateRoot)).json();
    const rawLauncher = await Bun.file(
      path.join(stateRoot, 'run-places', `launcher-${held.admissionId}.json`),
    ).json();
    expect('cwd' in rawAdmissions.admissions[0]).toBe(false);
    expect('cwd' in rawQueue.waiters[0]).toBe(false);
    expect('cwd' in rawLauncher).toBe(false);
    expect(await readRunCwd(stateRoot, held.admissionId)).toBe(path.resolve(holderDir));
    expect(await readRunCwd(stateRoot, waiting.waitId)).toBe(path.resolve(waiterDir));

    const snapshot = await readNodeQueue({ profileFile, ...probe });
    expect(snapshot).toMatchObject({
      status: 'ok',
      holders: [{ id: held.admissionId, cwd: path.resolve(holderDir) }],
      waiters: [{ waitId: waiting.waitId, cwd: path.resolve(waiterDir) }],
    });

    /* Corrupt waiter cwd sidecar fails closed as queue-unreadable rather than silently returning null. */
    await writeFile(
      path.join(stateRoot, 'run-places', `cwd-${waiting.waitId}.json`),
      '{ broken',
    );
    expect(await readNodeQueue({ profileFile, ...probe })).toMatchObject({
      status: 'unavailable',
      reason: 'queue-unreadable',
    });

    await waiting.leave();
    await held.release();
    expect(await readRunCwd(stateRoot, waiting.waitId)).toBeNull();
    expect(await readRunCwd(stateRoot, held.admissionId)).toBeNull();
  });
});
