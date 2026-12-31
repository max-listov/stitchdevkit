import { describe, expect, test } from 'bun:test';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { admitRun, describeRunAdmission, releaseRun } from '../src/run/admission.ts';
import { readRunAdmissions, runAdmissionsFile } from '../src/run/admission-registry.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

const tempRoot = temporaryRoots();
const identities = new Map<string, ProcessInstance>();

async function stateRoot(): Promise<string> {
  const root = await tempRoot('devkit-run-admission-');
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  identities.set(root, own.instance);
  return root;
}
async function fixtureIdentity(root: string, pid: number): Promise<ProcessInstance> {
  const current = identities.get(root);
  if (!current) throw new Error('test-process-identity-missing');
  return { ...current, startId: String(pid) };
}

/**
 * `resolveRunEnvelope` checked that `budget × concurrentRuns` fits inside the
 * declared share of the machine. That is a policy checked against itself; it
 * stopped nothing. Every run that asked got its own correct budget, nothing
 * counted them, and the third, fourth and tenth simultaneous run started
 * exactly as happily as the first — which is the state the envelope exists to
 * prevent, now with a file on disk claiming otherwise.
 */
describe('a node admits the runs it declared and no more', () => {
  test('the run past the limit is refused, and gets in once a place is freed', async () => {
    const root = await stateRoot();
    /* Two live neighbours, each holding a place. */
    const alive = new Set([4_001, 4_002]);
    const probeOwner = probeWhere((pid) => alive.has(pid) || pid === process.pid);

    const first = await admitRun({
      stateRoot: root,
      concurrentRuns: 2,
      label: 'gates',
      pid: 4_001,
      probeOwner,
      readProcessIdentity: (pid) => fixtureIdentity(root, pid),
    });
    const second = await admitRun({
      stateRoot: root,
      concurrentRuns: 2,
      label: 'gates',
      pid: 4_002,
      probeOwner,
      readProcessIdentity: (pid) => fixtureIdentity(root, pid),
    });
    expect([first.status, second.status]).toEqual(['admitted', 'admitted']);

    const third = await admitRun({
      stateRoot: root,
      concurrentRuns: 2,
      label: 'gates',
      pid: 4_003,
      probeOwner,
      readProcessIdentity: (pid) => fixtureIdentity(root, pid),
    });
    expect(third).toMatchObject({ status: 'refused', reason: 'run-admission-full' });
    expect(describeRunAdmission(third)).toContain('admits 2 concurrent run(s)');
    expect(describeRunAdmission(third)).toContain('PID 4001: "gates"');
    expect(describeRunAdmission(third)).toContain('PID 4002: "gates"');
    expect(describeRunAdmission(third)).not.toContain('PID 4003');

    /* The first finishes and gives its place back; the third now fits. */
    if (first.status !== 'admitted') throw new Error('first run refused');
    await releaseRun({ stateRoot: root, admissionId: first.admissionId });
    alive.delete(4_001);
    alive.add(4_003);
    expect(
      await admitRun({
        stateRoot: root,
        concurrentRuns: 2,
        label: 'gates',
        pid: 4_003,
        probeOwner,
        readProcessIdentity: (pid) => fixtureIdentity(root, pid),
      }),
    ).toMatchObject({ status: 'admitted' });
  });

  test('a run that asks and changes nobody leaves the registry as it is', async () => {
    const root = await stateRoot();
    const ask = (pid: number) =>
      admitRun({
        stateRoot: root,
        concurrentRuns: 1,
        label: 'gates',
        pid,
        probeOwner: probeWhere((one) => one === 4_001 || one === 4_002),
        readProcessIdentity: (one) => fixtureIdentity(root, one),
      });
    const holder = await ask(4_001);
    if (holder.status !== 'admitted') throw new Error('the first run was refused');
    /* A write replaces the file, so another one would have another inode. */
    const written = await stat(runAdmissionsFile(root), { bigint: true });
    for (let turn = 0; turn < 3; turn += 1)
      expect(await ask(4_002)).toMatchObject({ status: 'refused' });
    const left = await stat(runAdmissionsFile(root), { bigint: true });
    expect([left.ino, left.mtimeNs]).toEqual([written.ino, written.mtimeNs]);

    await releaseRun({ stateRoot: root, admissionId: holder.admissionId });
    expect((await readRunAdmissions(root)).admissions).toEqual([]);
  });

  test('a run that died without releasing does not hold a place forever', async () => {
    const root = await stateRoot();
    /* Admitted while alive... */
    await admitRun({
      stateRoot: root,
      concurrentRuns: 1,
      label: 'gates',
      pid: 5_001,
      probeOwner: probeWhere(() => true),
      readProcessIdentity: (pid) => fixtureIdentity(root, pid),
    });
    expect((await readRunAdmissions(root)).admissions).toHaveLength(1);

    /*
     * ...then killed with SIGKILL, which reaches no handler anywhere. Liveness
     * decides, not age: a run that legitimately takes an hour keeps its place,
     * and a dead one keeps nothing.
     */
    const next = await admitRun({
      stateRoot: root,
      concurrentRuns: 1,
      label: 'gates',
      pid: 5_002,
      probeOwner: probeWhere((pid) => pid === 5_002),
      readProcessIdentity: (pid) => fixtureIdentity(root, pid),
    });
    expect(next).toMatchObject({ status: 'admitted', held: 1, limit: 1 });
    expect((await readRunAdmissions(root)).admissions.map((entry) => entry.pid)).toEqual([
      5_002,
    ]);
  });

  test('a place given back twice is given back once', async () => {
    const root = await stateRoot();
    const admitted = await admitRun({
      stateRoot: root,
      concurrentRuns: 1,
      label: 'gates',
      pid: 6_001,
      probeOwner: probeWhere(() => true),
      readProcessIdentity: (pid) => fixtureIdentity(root, pid),
    });
    if (admitted.status !== 'admitted') throw new Error('unreachable');

    await admitted.release();
    await admitted.release();
    expect((await readRunAdmissions(root)).admissions).toEqual([]);
  });

  /**
   * The failure that would undo the whole mechanism: reading a damaged registry
   * as an empty one admits every run on the machine at once, which is the exact
   * state this exists to prevent, reached through the thing preventing it.
   */
  test('a damaged registry refuses rather than reading as empty', async () => {
    const root = await stateRoot();
    await writeFile(runAdmissionsFile(root), '{ not json at all\n');

    await expect(readRunAdmissions(root)).rejects.toThrow(/run-admissions-unreadable/);
    await expect(
      admitRun({ stateRoot: root, concurrentRuns: 4, label: 'gates' }),
    ).rejects.toThrow(/run-admissions-unreadable/);
  });

  test('the registry is written canonically, so two nodes compare', async () => {
    const root = await stateRoot();
    await admitRun({
      stateRoot: root,
      concurrentRuns: 3,
      label: 'gates',
      pid: 7_002,
      probeOwner: probeWhere(() => true),
      readProcessIdentity: (pid) => fixtureIdentity(root, pid),
    });
    await admitRun({
      stateRoot: root,
      concurrentRuns: 3,
      label: 'gates',
      pid: 7_001,
      probeOwner: probeWhere(() => true),
      readProcessIdentity: (pid) => fixtureIdentity(root, pid),
    });

    const written: unknown = JSON.parse(await readFile(runAdmissionsFile(root), 'utf8'));
    expect(written).toMatchObject({ schema: 'run-admissions/v2' });
    expect((await readRunAdmissions(root)).admissions.map((entry) => entry.pid)).toEqual([
      7_001, 7_002,
    ]);
  });
});
