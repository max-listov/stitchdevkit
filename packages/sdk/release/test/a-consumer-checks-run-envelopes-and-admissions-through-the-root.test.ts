import { expect, test } from 'bun:test';
import {
  admitRun,
  type RunEnvelopePolicy,
  RunEnvelopePolicySchema,
  type RunEnvelopeProbe,
  type RunEnvelopeResolution,
  readRunAdmissions,
  resolveRunEnvelope,
} from 'stitchdevkit/release';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/*
 * A consumer qualifies its own runs on any machine, a Mac included, through the package root:
 * it resolves an envelope against a probe it supplies instead of the node's systemd, and it
 * reads who holds a run slot instead of opening the registry file.
 */
const policy: RunEnvelopePolicy = RunEnvelopePolicySchema.parse({
  budget: { memoryMb: 512, cpuPercent: 50, scratchMb: 64 },
  concurrentRuns: 1,
});
const probe = (limits: boolean): RunEnvelopeProbe => ({
  async scopeLimits() {
    return limits;
  },
});

test('a node that cannot limit a scope refuses by name, and one that can wraps the run in a bounded unit', async () => {
  const refused: RunEnvelopeResolution = await resolveRunEnvelope({
    policy,
    probe: probe(false),
    machineCpuCount: 8,
    cgroup: null,
  });
  expect(refused).toMatchObject({
    status: 'refused',
    reason: 'run-envelope-unenforceable',
  });
  const bounded = await resolveRunEnvelope({
    policy,
    probe: probe(true),
    machineCpuCount: 8,
    cgroup: null,
  });
  if (bounded.status !== 'bounded') throw new Error(`refused: ${bounded.detail}`);
  expect(bounded.wrapper).toContain('systemd-run');
  expect(bounded.wrapper).toContain('--property=MemoryMax=512M');
});

test('who holds a run slot is read with its label and pid, and the slot is free once released', async () => {
  const stateRoot = await tempRoot('consumer-run-admissions-');
  const admitted = await admitRun({
    stateRoot,
    concurrentRuns: 1,
    label: 'qualification',
  });
  if (admitted.status !== 'admitted') throw new Error('the only slot was refused');
  expect((await readRunAdmissions(stateRoot)).admissions).toEqual([
    expect.objectContaining({ label: 'qualification', pid: process.pid }),
  ]);
  await admitted.release();
  expect((await readRunAdmissions(stateRoot)).admissions).toEqual([]);
});
