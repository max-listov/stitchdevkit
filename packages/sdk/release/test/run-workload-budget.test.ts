import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { admitRun } from '../src/run/admission.ts';
import { runMemoryRefusal } from '../src/run/admission-memory.ts';
import { readRunAdmissions } from '../src/run/admission-registry.ts';
import { resolveRunEnvelope } from '../src/run/envelope.ts';
import { type RunBudget, RunEnvelopePolicySchema } from '../src/run/envelope-contract.ts';
import { WorkloadLaunchRequestSchema } from '../src/run/workload/launch-contract.ts';
import {
  describeLaunchProtocol,
  launchResultOf,
} from '../src/run/workload/launch-result.ts';
import { launchRequest } from './fixtures/launch-request.ts';

const tempRoot = temporaryRoots();

const ceiling: RunBudget = { memoryMb: 7168, cpuPercent: 200, scratchMb: 3072 };
const small: RunBudget = { memoryMb: 256, cpuPercent: 50, scratchMb: 8 };
const policy = { budget: ceiling, concurrentRuns: 1 };
const probe = { scopeLimits: async () => true };

test('an explicit operation budget narrows kernel limits and leaves node policy unchanged', async () => {
  const before = JSON.stringify(policy);
  const result = await resolveRunEnvelope({
    policy,
    probe,
    requestedBudget: small,
    machineCpuCount: 4,
  });
  expect(result.status).toBe('bounded');
  if (result.status !== 'bounded') throw new Error(JSON.stringify(result));
  expect(result.budget).toEqual(small);
  expect(result.wrapper).toContain('--property=MemoryMax=256M');
  expect(result.wrapper).toContain('--property=CPUQuota=50%');
  expect(JSON.stringify(policy)).toBe(before);
  const inherited = await resolveRunEnvelope({ policy, probe, machineCpuCount: 4 });
  expect(inherited).toMatchObject({ status: 'bounded', budget: ceiling });
});

for (const key of ['memoryMb', 'cpuPercent', 'scratchMb']) {
  test(`a request exceeding ${key} refuses before the capability probe`, async () => {
    let probed = false;
    const result = await resolveRunEnvelope({
      policy,
      requestedBudget: { ...ceiling, [key]: 100_000 },
      probe: {
        scopeLimits: async () => {
          probed = true;
          return true;
        },
      },
      machineCpuCount: 4,
    });
    expect(result).toMatchObject({
      status: 'refused',
      reason: 'run-workload-budget-exceeded',
    });
    expect(result.status === 'refused' && result.detail).toContain(key);
    expect(probed).toBe(false);
  });
}

test('a held scope cannot claim an explicit operation budget without enforcing it', async () => {
  const placed = RunEnvelopePolicySchema.parse({
    ...policy,
    placement: { manager: 'system', slice: 'fixture.slice' },
  });
  const unit = 'devkit-run-0123456789ab.scope';
  const input = {
    policy: placed,
    probe,
    machineCpuCount: 4,
    cgroup: `/fixture.slice/${unit}`,
  };
  expect(await resolveRunEnvelope(input)).toMatchObject({
    status: 'bounded',
    budget: ceiling,
    unit,
    wrapper: [],
  });
  for (const requestedBudget of [small, ceiling])
    expect(await resolveRunEnvelope({ ...input, requestedBudget })).toMatchObject({
      status: 'refused',
      reason: 'run-envelope-unenforceable',
      detail: expect.stringContaining('held scope'),
    });
});

test('a small request cannot hide an invalid node share or concurrency declaration', async () => {
  const result = await resolveRunEnvelope({
    policy: { ...policy, concurrentRuns: 10 },
    probe,
    requestedBudget: small,
    machineCpuCount: 4,
  });
  expect(result).toMatchObject({
    status: 'refused',
    reason: 'run-envelope-exceeds-machine',
  });
});

test('memory reservations distinguish exact fit, short headroom, unknown claims and arithmetic overflow', () => {
  const bytes = small.memoryMb * 1024 * 1024;
  expect(
    runMemoryRefusal({ request: small, availableBytes: bytes, held: [] }),
  ).toBeNull();
  expect(
    runMemoryRefusal({ request: small, availableBytes: bytes - 1, held: [] }),
  ).toMatchObject({ reason: 'run-workload-headroom-insufficient' });
  expect(
    runMemoryRefusal({
      request: small,
      availableBytes: bytes * 2 - 1,
      held: [{ budget: small }],
    }),
  ).toMatchObject({ detail: expect.stringContaining(`held=${bytes} B`) });
  expect(
    runMemoryRefusal({ request: small, availableBytes: bytes * 2, held: [{}] }),
  ).toMatchObject({ reason: 'run-admission-memory-unverifiable' });
  expect(() =>
    runMemoryRefusal({ request: small, availableBytes: Number.NaN, held: [] }),
  ).toThrow();
  expect(() =>
    runMemoryRefusal({
      request: { ...small, memoryMb: Number.MAX_SAFE_INTEGER },
      availableBytes: 0,
      held: [],
    }),
  ).toThrow('run-admission-memory-overflow');
});

test('public discovery exposes the budget and exact completed receipt preserves it', () => {
  const request = WorkloadLaunchRequestSchema.parse(
    launchRequest({ budget: small, io: 'finite' }),
  );
  expect(request.budget).toEqual(small);
  expect(describeLaunchProtocol().request).toHaveProperty('properties.budget');
  expect(
    launchResultOf({
      status: 'completed',
      admissionId: crypto.randomUUID(),
      budget: small,
      exitCode: 17,
      signal: null,
      reason: null,
      stdout: new Uint8Array(),
      stderr: new Uint8Array(),
    }),
  ).toMatchObject({ status: 'completed', exitCode: 17, budget: small });
  for (const budget of [
    { ...small, memoryMb: 0 },
    { ...small, cpuPercent: -1 },
    { memoryMb: 32 },
    { ...small, scratchMb: 0.5 },
  ])
    expect(WorkloadLaunchRequestSchema.safeParse({ ...request, budget }).success).toBe(
      false,
    );
});

test('a run without a scope records its budget and is weighed only beside others', async () => {
  const stateRoot = await tempRoot('run-admission-budget-');
  const admit = (label: string, availableBytes: number) =>
    admitRun({
      stateRoot,
      concurrentRuns: 2,
      label,
      memory: { budget: small, measureAvailableBytes: async () => availableBytes },
    });
  const first = await admit('alone', 0);
  expect(first.status).toBe('admitted');
  expect((await readRunAdmissions(stateRoot)).admissions[0]?.budget).toEqual(small);
  expect(await admit('beside', 0)).toMatchObject({
    status: 'refused',
    reason: 'run-workload-headroom-insufficient',
  });
});
