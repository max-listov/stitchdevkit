import { expect, test } from 'bun:test';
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
  const waves = processStopWaves(
    processes,
    new Set(['backend', 'worker', 'web']),
    new Set(['backend', 'worker', 'web', 'tma']),
  );
  expect(waves).toEqual([['web', 'worker'], ['backend']]);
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
    processStopWaves(
      processes,
      new Set(['backend']),
      new Set(processes.map((p) => p.name)),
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
  expect(processStopWaves(processes, new Set(['backend']), new Set(['backend']))).toEqual(
    [['backend']],
  );
  expect(
    processStopWaves(processes, new Set(['worker']), new Set(['backend', 'worker'])),
  ).toEqual([['worker']]);
});
