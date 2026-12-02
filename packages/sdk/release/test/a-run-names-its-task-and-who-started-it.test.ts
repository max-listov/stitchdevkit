import { expect, test } from 'bun:test';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readNodeQueue } from 'stitchdevkit/release/run-observation';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_RUN_ENVELOPE_FILE } from '../src/node/run-policy.ts';
import { admitRun, releaseRun } from '../src/run/admission.ts';
import {
  ageRunWaiters,
  enterRunQueue,
  RUN_WAITER_AGING_SECONDS,
  readRunWaiters,
} from '../src/run/admission-queue.ts';
import { runInitiatorOf } from '../src/run/run-origin.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

const tempRoot = temporaryRoots();

async function identity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

async function node(): Promise<{ profileFile: string; stateRoot: string }> {
  const stateRoot = await tempRoot('run-origin-state-');
  const profileFile = await stagedProfile({ ...baseProfile, stateRoot });
  await writeFile(
    path.join(path.dirname(profileFile), NODE_RUN_ENVELOPE_FILE),
    JSON.stringify({
      schema: 'node-run-envelope/v2',
      policy: {
        budget: { memoryMb: 512, cpuPercent: 50, scratchMb: 64 },
        concurrentRuns: 1,
      },
    }),
  );
  return { profileFile, stateRoot };
}

/*
 * A watcher of the node asked «what is this run and who started it» and answered by walking the
 * process tree. The run says it: its task as the caller named it, and the session that started it
 * with how far that is proven.
 */
test('the holder and the waiter carry their task and who started them', async () => {
  const { profileFile, stateRoot } = await node();
  const alive = new Set([process.pid, 8_001, 8_002]);
  const probe = {
    probeOwner: probeWhere((pid) => alive.has(pid)),
    readProcessIdentity: identity,
  };
  const held = await admitRun({
    stateRoot,
    concurrentRuns: 1,
    label: 'app-alpha-build',
    place: {
      project: 'app-alpha',
      unit: 'devkit-run-0123456789ab.scope',
      manager: 'system',
    },
    kind: 'build',
    task: 'app-alpha:2026-01-01-a-task.md',
    initiator: { address: 'node-a:session-one', proof: 'environment' },
    ...probe,
  });
  if (held.status !== 'admitted') throw new Error('the free place was refused');
  const waiter = await enterRunQueue({
    stateRoot,
    label: 'bare-shell-gate',
    waitSeconds: 60,
    pid: 8_001,
    kind: 'gate',
    ...probe,
  });
  const queue = await readNodeQueue({ profileFile, ...probe });
  if (queue.status !== 'ok') throw new Error('the queue was not read');
  expect(queue.holders).toEqual([
    expect.objectContaining({
      label: 'app-alpha-build',
      kind: 'build',
      task: 'app-alpha:2026-01-01-a-task.md',
      initiator: { address: 'node-a:session-one', proof: 'environment' },
    }),
  ]);
  /* Started from a shell that names no session: nobody, never the address of someone else. */
  expect(queue.waiters).toEqual([
    expect.objectContaining({ label: 'bare-shell-gate', task: null, initiator: null }),
  ]);
  await waiter.leave();
  await releaseRun({ stateRoot, admissionId: held.admissionId });
  /* The record leaves with the place it described. */
  expect(
    (await readdir(path.join(stateRoot, 'run-places'))).filter((name) =>
      name.startsWith('origin-'),
    ),
  ).toEqual([]);
});

test('a session is the initiator by proof of its boundary, else by its own word, else nobody', () => {
  expect(
    runInitiatorOf(
      {
        launcher: 'stitchmux',
        id: 'one',
        label: 'node-a:session-one',
        project: null,
        agent: null,
        parent: null,
      },
      { STITCHMUX_ADDRESS: 'node-a:another' },
    ),
  ).toEqual({ address: 'node-a:session-one', proof: 'boundary' });
  expect(runInitiatorOf(null, { STITCHMUX_ADDRESS: 'node-a:session-two' })).toEqual({
    address: 'node-a:session-two',
    proof: 'environment',
  });
  expect(runInitiatorOf(null, {})).toBeNull();
});

/*
 * Priorities alone starve: while the first project keeps arriving, a run of another never reaches
 * the head of the line. After the aging time its entry takes the highest priority in the file, so
 * every DevKit on the node reads the same head.
 */
test('a run that waited the aging time is no longer passed by a higher priority', async () => {
  const { stateRoot } = await node();
  const alive = new Set([8_001, 8_002, 8_003]);
  const probe = {
    probeOwner: probeWhere((pid) => alive.has(pid)),
    readProcessIdentity: identity,
  };
  const began = Date.parse('2026-01-01T00:00:00Z');
  const at = (seconds: number) => () => new Date(began + seconds * 1_000);
  await enterRunQueue({
    stateRoot,
    label: 'library-gate',
    waitSeconds: 7_200,
    pid: 8_001,
    project: 'library',
    now: at(0),
    ...probe,
  });
  await enterRunQueue({
    stateRoot,
    label: 'product-build',
    waitSeconds: 7_200,
    pid: 8_002,
    project: 'product',
    priority: 50,
    now: at(60),
    ...probe,
  });
  /* Before the aging time the higher priority is first, though it came later. */
  expect(
    (await ageRunWaiters(stateRoot, { ...probe, now: at(120) })).map(
      (waiter) => waiter.label,
    ),
  ).toEqual(['product-build', 'library-gate']);
  await enterRunQueue({
    stateRoot,
    label: 'product-build-next',
    waitSeconds: 7_200,
    pid: 8_003,
    project: 'product',
    priority: 50,
    now: at(RUN_WAITER_AGING_SECONDS),
    ...probe,
  });
  expect(
    (await ageRunWaiters(stateRoot, { ...probe, now: at(RUN_WAITER_AGING_SECONDS) })).map(
      (waiter) => waiter.label,
    ),
  ).toEqual(['library-gate', 'product-build', 'product-build-next']);
  /* The file itself changed, so a reader that knows nothing of aging orders it the same way. */
  expect(
    (await readRunWaiters(stateRoot, probe)).map((waiter) => [
      waiter.label,
      waiter.priority,
    ]),
  ).toEqual([
    ['library-gate', 100],
    ['product-build', 50],
    ['product-build-next', 50],
  ]);
});
