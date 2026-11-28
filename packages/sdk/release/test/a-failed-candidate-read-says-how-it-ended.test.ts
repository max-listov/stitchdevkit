import { expect, test } from 'bun:test';
import { NodeUpdateRefusal } from '../src/node/update/refusal.ts';
import {
  commandEndQualifier,
  planeMismatchQualifier,
} from '../src/node/update/verification.ts';

test('a read that exited or was stopped reports how, in the result text', () => {
  for (const [outcome, detail] of [
    [{ exitCode: 3, signal: null }, 'node-update-candidate-read-failed: exit-3'],
    [
      { exitCode: null, signal: 'SIGTERM' },
      'node-update-candidate-read-failed: signal-sigterm',
    ],
  ] satisfies [{ exitCode: number | null; signal: string | null }, string][]) {
    const refusal = new NodeUpdateRefusal('candidate-read-failed', {
      qualifier: commandEndQualifier(outcome),
    });
    expect(refusal.externalDetail()).toBe(detail);
  }
});

test('a plane that is not the candidate says which versions it read', () => {
  for (const [observed, detail] of [
    [
      { plane: '0.210.1', freshness: '0.210.1' },
      'node-update-candidate-plane-mismatch: plane-0-210-1-freshness-0-210-1',
    ],
    [
      { plane: '0.210.2', freshness: null },
      'node-update-candidate-plane-mismatch: plane-0-210-2-freshness-absent',
    ],
  ] satisfies [{ plane: string | null; freshness: string | null }, string][]) {
    const refusal = new NodeUpdateRefusal('candidate-plane-mismatch', {
      qualifier: planeMismatchQualifier(observed),
    });
    expect(refusal.externalDetail()).toBe(detail);
  }
});
