import { expect, test } from 'bun:test';
import { planPm2Mutation } from '../src/adapters/pm2-mutation.ts';
import {
  ProcessStopOrderError,
  processStopWaves,
} from '../src/process/process-stop-order.ts';

const processes = [
  { name: 'backend' },
  { name: 'worker', dependsOn: ['backend'] },
  { name: 'web' },
  { name: 'tma' },
];

test('dependent drains before API; independent stops share a wave and skipped TMA is retained', () => {
  const result = planPm2Mutation(
    { backend: 'reconcile', worker: 'reconcile', web: 'reconcile', tma: 'skip' },
    new Set(['backend', 'worker', 'web', 'tma']),
    processes,
  );
  expect(result.stopWaves).toEqual([['web', 'worker'], ['backend']]);
  expect(result.stale).not.toContain('tma');
});

test('missing, self-cycle and transitive cycles refuse before mutation', () => {
  expect(() =>
    processStopWaves([{ name: 'worker', dependsOn: ['absent'] }], new Set()),
  ).toThrow('missing-dependency');
  expect(() =>
    processStopWaves([{ name: 'worker', dependsOn: ['worker'] }], new Set()),
  ).toThrow('dependency-cycle');
  expect(() =>
    processStopWaves(
      [
        { name: 'a', dependsOn: ['b'] },
        { name: 'b', dependsOn: ['c'] },
        { name: 'c', dependsOn: ['a'] },
      ],
      new Set(),
    ),
  ).toThrow('a -> b -> c -> a');
});

test('alphabetic backend-first plan cannot stop an API needed by retained worker', () => {
  try {
    planPm2Mutation(
      { backend: 'reconcile', worker: 'skip', web: 'skip', tma: 'skip' },
      new Set(processes.map((p) => p.name)),
      processes,
    );
    throw new Error('unexpected acceptance');
  } catch (error) {
    expect(error).toBeInstanceOf(ProcessStopOrderError);
    if (!(error instanceof ProcessStopOrderError)) throw error;
    expect(error.code).toBe('retained-dependent');
    expect(error.processes).toEqual(['worker', 'backend']);
  }
});

test('a new unregistered worker does not block API reconcile; retained backend is allowed', () => {
  expect(
    planPm2Mutation(
      { backend: 'reconcile', worker: 'reconcile' },
      new Set(['backend']),
      processes,
    ).stopWaves,
  ).toEqual([['backend']]);
  expect(
    planPm2Mutation(
      { backend: 'skip', worker: 'reconcile' },
      new Set(['backend', 'worker']),
      processes,
    ).stopWaves,
  ).toEqual([['worker']]);
});
