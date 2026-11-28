import { expect, test } from 'bun:test';
import {
  permitsStopExit,
  StopExitPolicySchema,
} from '../src/contract/stop-exit-policy.ts';

test('signal codes are scoped; defaults, arbitrary exits, forced kills and disagreement refuse', () => {
  const policy = StopExitPolicySchema.parse({
    kind: 'signal-exit-code',
    codes: [130, 143],
  });
  for (const code of [130, 143]) {
    expect(
      permitsStopExit({
        policy,
        journalCode: code,
        readbackCode: code,
        journalSignal: 'SIGINT',
      }),
    ).toBe(true);
    expect(
      permitsStopExit({ journalCode: code, readbackCode: code, journalSignal: 'SIGINT' }),
    ).toBe(false);
  }
  for (const code of [0, 130, 143]) {
    expect(
      permitsStopExit({
        policy,
        journalCode: code,
        readbackCode: code,
        journalSignal: 'SIGKILL',
      }),
    ).toBe(false);
    expect(
      permitsStopExit({
        policy,
        journalCode: code,
        readbackCode: null,
        journalSignal: 'SIGINT',
      }),
    ).toBe(false);
  }
  expect(
    permitsStopExit({ policy, journalCode: 7, readbackCode: 7, journalSignal: 'SIGINT' }),
  ).toBe(false);
  expect(
    permitsStopExit({ journalCode: 0, readbackCode: 0, journalSignal: 'SIGINT' }),
  ).toBe(true);
  expect(
    permitsStopExit({
      policy,
      journalCode: 130,
      readbackCode: 0,
      journalSignal: 'SIGINT',
    }),
  ).toBe(false);
  for (const codes of [[], [7], [130, 130], [130, 143, 130]])
    expect(
      StopExitPolicySchema.safeParse({ kind: 'signal-exit-code', codes }).success,
    ).toBe(false);
});
