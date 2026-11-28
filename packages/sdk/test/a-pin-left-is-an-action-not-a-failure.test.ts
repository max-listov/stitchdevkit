import { expect, test } from 'bun:test';
import {
  ACTION_REQUIRED_EXIT,
  ownerWorkerExitCode,
} from '../src/consumer-update/worker-outcome.ts';

/*
 * A pin that still names the replaced suite is an action left to the consumer, not a failure of
 * the update and not a success: its own exit code, so a caller can tell the three apart.
 */
test('applied and clean is 0, applied with pins left is the action-required code', () => {
  expect(
    ownerWorkerExitCode({
      mode: 'applied',
      staleReferences: 0,
      followThrough: { status: 'completed' },
    }),
  ).toBe(0);
  expect(
    ownerWorkerExitCode({ mode: 'applied', staleReferences: 2, followThrough: null }),
  ).toBe(ACTION_REQUIRED_EXIT);
});

test('a failed follow-through or a required adoption is exit 1', () => {
  expect(
    ownerWorkerExitCode({
      mode: 'applied',
      staleReferences: 0,
      followThrough: { status: 'failed' },
    }),
  ).toBe(1);
  expect(
    ownerWorkerExitCode({
      mode: 'adoption-required',
      staleReferences: 0,
      followThrough: null,
    }),
  ).toBe(1);
});
