import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessOwnerEvidence } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { nodeStateLockFile, withNodeStateLock } from '../src/node/state-lock.ts';
import { admitRun, readRunAdmissions, releaseRun } from '../src/run/admission.ts';
import { admissionProcessIsHeld } from '../src/run/admission-process.ts';
import { runAdmissionsFile } from '../src/run/admission-registry.ts';

const tempRoot = temporaryRoots();
async function stateRoot() {
  const root = await tempRoot('run-admission-lifetime-');
  return root;
}

test('jobs in one supervisor consume independent tokens and stale release cannot free another job', async () => {
  const root = await stateRoot();
  const first = await admitRun({ stateRoot: root, concurrentRuns: 2, label: 'first' });
  const second = await admitRun({ stateRoot: root, concurrentRuns: 2, label: 'second' });
  expect(first.status).toBe('admitted');
  expect(second.status).toBe('admitted');
  expect(
    await admitRun({ stateRoot: root, concurrentRuns: 2, label: 'third' }),
  ).toMatchObject({ status: 'refused', reason: 'run-admission-full' });
  if (first.status !== 'admitted' || second.status !== 'admitted')
    throw new Error('fixture admission refused');
  expect(first.admissionId).not.toBe(second.admissionId);
  await first.release();
  await first.release();
  await releaseRun({ stateRoot: root, admissionId: randomUUID() });
  expect(
    (await readRunAdmissions(root)).admissions.map((entry) => entry.admissionId),
  ).toEqual([second.admissionId]);
  await second.release();
  expect((await readRunAdmissions(root)).admissions).toEqual([]);
});

test('a reused live PID lifetime is reclaimed and its old token cannot release the replacement', async () => {
  const root = await stateRoot();
  const admitted = await admitRun({ stateRoot: root, concurrentRuns: 1, label: 'old' });
  if (admitted.status !== 'admitted') throw new Error('fixture admission refused');
  const registry = await readRunAdmissions(root);
  const [entry] = registry.admissions;
  if (!entry) throw new Error('fixture admission missing');
  // A recorded start identity from an earlier lifetime with the same live PID.
  await writeFile(
    runAdmissionsFile(root),
    JSON.stringify({
      ...registry,
      admissions: [
        { ...entry, process: { ...entry.process, startId: `${entry.process.startId}0` } },
      ],
    }),
  );
  const replacement = await admitRun({
    stateRoot: root,
    concurrentRuns: 1,
    label: 'new',
  });
  expect(replacement.status).toBe('admitted');
  if (replacement.status !== 'admitted') throw new Error('replacement refused');
  await admitted.release();
  expect(
    (await readRunAdmissions(root)).admissions.map((value) => value.admissionId),
  ).toEqual([replacement.admissionId]);
  await replacement.release();
});

test('a cancelled queued claim leaves no admission and preserves the caller reason', async () => {
  const root = await stateRoot();
  await mkdir(path.join(root, 'locks'));
  const held = Promise.withResolvers<void>();
  const unlock = Promise.withResolvers<void>();
  const owner = withNodeStateLock(
    { stateRoot: root, name: 'run-admissions' },
    async () => {
      held.resolve();
      await unlock.promise;
    },
  );
  await held.promise;
  const controller = new AbortController();
  const reason = new Error('cancelled queued launch');
  const pending = admitRun({
    stateRoot: root,
    concurrentRuns: 1,
    label: 'cancelled',
    signal: controller.signal,
  });
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  unlock.resolve();
  await owner;
  expect((await readRunAdmissions(root)).admissions).toEqual([]);
  const next = await admitRun({ stateRoot: root, concurrentRuns: 1, label: 'next' });
  expect(next.status).toBe('admitted');
  if (next.status === 'admitted') await next.release();
});

/*
 * A writer that dies between creating the lock file and recording itself leaves
 * a file with no owner, a half-written one, or a token a retired mechanism
 * wrote. None of them is a holder: the kernel holds the lock on a descriptor
 * and released it with the process, so the next admission proceeds at once and
 * does not wait out a grace period nor judge the file stale.
 */
const crashResidue: ReadonlyArray<{ kind: string; record: string }> = [
  { kind: 'empty (crashed before recording an owner)', record: '' },
  { kind: 'malformed (crashed mid-write)', record: '{malformed' },
  { kind: 'a token of the retired owner protocol', record: randomUUID() },
];
for (const { kind, record } of crashResidue)
  test(`a lock file left by a crashed writer holds nothing: ${kind}`, async () => {
    const root = await stateRoot();
    await mkdir(path.join(root, 'locks'));
    const file = nodeStateLockFile(root, 'run-admissions');
    await writeFile(file, record);
    await utimes(file, new Date(0), new Date(0));
    const admitted = await admitRun({
      stateRoot: root,
      concurrentRuns: 1,
      label: 'after-crash',
      waitMs: 500,
    });
    expect(admitted.status).toBe('admitted');
    if (admitted.status === 'admitted') await admitted.release();
    expect((await readRunAdmissions(root)).admissions).toEqual([]);
  });

test('a live holder blocks the next admission until its wait runs out', async () => {
  const root = await stateRoot();
  const held = Promise.withResolvers<void>();
  const unlock = Promise.withResolvers<void>();
  const holder = withNodeStateLock(
    { stateRoot: root, name: 'run-admissions' },
    async () => {
      held.resolve();
      await unlock.promise;
    },
  );
  await held.promise;
  await expect(
    admitRun({ stateRoot: root, concurrentRuns: 1, label: 'refused', waitMs: 30 }),
  ).rejects.toThrow('node-state-lock-timeout');
  unlock.resolve();
  await holder;
});

test('v1 needs a quiescent migration and unreadable registry IO never creates an empty registry', async () => {
  const root = await stateRoot();
  const file = runAdmissionsFile(root);
  await writeFile(
    file,
    JSON.stringify({
      schema: 'run-admissions/v1',
      admissions: [
        { pid: process.pid, label: 'active', admittedAt: new Date().toISOString() },
      ],
    }),
  );
  await expect(
    admitRun({ stateRoot: root, concurrentRuns: 2, label: 'refused' }),
  ).rejects.toThrow('run-admissions-migration-required');
  await writeFile(file, JSON.stringify({ schema: 'run-admissions/v1', admissions: [] }));
  const admitted = await admitRun({
    stateRoot: root,
    concurrentRuns: 1,
    label: 'migrated',
  });
  expect((await readRunAdmissions(root)).schema).toBe('run-admissions/v2');
  if (admitted.status === 'admitted') await admitted.release();
  await rm(file);
  await mkdir(file);
  await expect(readRunAdmissions(root)).rejects.toThrow('run-admissions-unreadable');
  await expect(
    admitRun({ stateRoot: root, concurrentRuns: 1, label: 'refused' }),
  ).rejects.toThrow('run-admissions-unreadable');
  await expect(
    releaseRun({ stateRoot: root, admissionId: randomUUID() }),
  ).rejects.toThrow('run-admissions-unreadable');
});

/*
 * The decision "is this recorded holder still there" is one function with the
 * probe injected whole, so each outcome of the production probe is exercised
 * here exactly as production decides it.
 */
describe('a recorded admission holder is released only on proven absence', () => {
  const entry = {
    pid: 4_242,
    process: { platform: 'linux', bootId: 'boot-a', namespace: 'host', startId: '123' },
  } satisfies Parameters<typeof admissionProcessIsHeld>[0];
  const cases: ReadonlyArray<{
    name: string;
    evidence: ProcessOwnerEvidence;
    held: boolean;
  }> = [
    { name: 'alive', evidence: { liveness: 'alive', identity: 'matched' }, held: true },
    {
      name: 'pid gone',
      evidence: { liveness: 'gone', identity: 'pid-gone' },
      held: false,
    },
    {
      name: 'other boot',
      evidence: { liveness: 'gone', identity: 'different-boot' },
      held: false,
    },
    {
      name: 'reused pid',
      evidence: { liveness: 'gone', identity: 'reused-pid' },
      held: false,
    },
    {
      name: 'unavailable evidence',
      evidence: { liveness: 'not-probed', identity: 'unavailable' },
      held: true,
    },
  ];
  for (const { name, evidence, held } of cases)
    test(`${name}: ${held ? 'keeps' : 'releases'} the slot`, async () => {
      expect(
        await admissionProcessIsHeld(entry, { probeOwner: async () => evidence }),
      ).toBe(held);
    });

  test('the production probe keeps this very process and releases another lifetime of its pid', async () => {
    const own = await observeProcessInstance(process.pid);
    if (own.state !== 'observed') throw new Error('own lifetime unavailable');
    expect(
      await admissionProcessIsHeld({ pid: process.pid, process: own.instance }, {}),
    ).toBe(true);
    expect(
      await admissionProcessIsHeld(
        {
          pid: process.pid,
          process: { ...own.instance, startId: `${own.instance.startId}0` },
        },
        {},
      ),
    ).toBe(false);
  });
});

test('unverifiable new owner and duplicate retained tokens refuse without making admission empty', async () => {
  const root = await stateRoot();
  await expect(
    admitRun({
      stateRoot: root,
      concurrentRuns: 1,
      label: 'unknown',
      readProcessIdentity: async () => null,
    }),
  ).rejects.toThrow('run-admission-owner-unverifiable');
  expect((await readRunAdmissions(root)).admissions).toEqual([]);
  const admitted = await admitRun({ stateRoot: root, concurrentRuns: 1, label: 'known' });
  if (admitted.status !== 'admitted') throw new Error('fixture admission refused');
  const registry = await readRunAdmissions(root);
  await writeFile(
    runAdmissionsFile(root),
    JSON.stringify({
      ...registry,
      admissions: [...registry.admissions, ...registry.admissions],
    }),
  );
  await expect(readRunAdmissions(root)).rejects.toThrow('run-admissions-unreadable');
});
