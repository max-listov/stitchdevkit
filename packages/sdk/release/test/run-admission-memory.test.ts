import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { admitRun } from '../src/run/admission.ts';
import { readRunAdmissions } from '../src/run/admission-registry.ts';
import type { RunBudget } from '../src/run/envelope-contract.ts';
import type { RunWorkloadScope } from '../src/run/workload/scope.ts';

const temporary = temporaryRoots();
const budget: RunBudget = { memoryMb: 256, cpuPercent: 100, scratchMb: 8 };
const bytes = budget.memoryMb * 1024 * 1024;
const workload = (): RunWorkloadScope => ({
  unit: `devkit-workload-${crypto.randomUUID()}.scope`,
  manager: 'system',
  phase: 'pending',
});

test('the shared atomic lock prevents two callers claiming the same headroom and keeps the full budget until release', async () => {
  const stateRoot = await temporary('admission-memory-');
  const input = {
    stateRoot,
    label: 'memory-fixture',
    concurrentRuns: 2,
    memory: { budget, measureAvailableBytes: async () => bytes + 1024 },
  };
  const outcomes = await Promise.all(
    [1, 2].map(() => admitRun({ ...input, workload: workload() })),
  );
  expect(outcomes.filter((entry) => entry.status === 'admitted')).toHaveLength(1);
  expect(outcomes.find((entry) => entry.status === 'refused')).toMatchObject({
    reason: 'run-workload-headroom-insufficient',
  });
  const [entry] = (await readRunAdmissions(stateRoot)).admissions;
  expect(entry?.budget).toEqual(budget);
  expect(entry?.workload?.phase).toBe('pending');
  const first = outcomes.find((outcome) => outcome.status === 'admitted');
  if (first?.status !== 'admitted') throw new Error('fixture-admission-missing');
  await first.release();
  expect((await readRunAdmissions(stateRoot)).admissions).toEqual([]);
  const next = await admitRun({ ...input, workload: workload() });
  expect(next.status).toBe('admitted');
  if (next.status === 'admitted') await next.release();
});

test('unknown memory evidence, malformed budget and a source exception never publish a reservation', async () => {
  const stateRoot = await temporary('admission-memory-unreadable-');
  const input = {
    stateRoot,
    label: 'fixture',
    concurrentRuns: 1,
    workload: workload(),
    memory: {
      budget,
      measureAvailableBytes: async () => {
        throw new Error('memory-source-EIO');
      },
    },
  };
  await expect(admitRun(input)).rejects.toThrow('memory-source-EIO');
  await expect(
    admitRun({
      ...input,
      memory: { budget, measureAvailableBytes: async () => Number.NaN },
    }),
  ).rejects.toThrow();
  await expect(
    admitRun({
      ...input,
      memory: {
        budget: { ...budget, memoryMb: -1 },
        measureAvailableBytes: async () => bytes,
      },
    }),
  ).rejects.toThrow();
  expect((await readRunAdmissions(stateRoot)).admissions).toEqual([]);
});
