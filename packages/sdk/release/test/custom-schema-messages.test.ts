import { expect, test } from 'bun:test';
import { ReleaseAvailabilityPolicySchema } from '../../src/release-availability.ts';

test('a declaration that names a function by value is refused with the schema message', () => {
  const refusal = ReleaseAvailabilityPolicySchema.safeParse({
    probeId: 'api',
    sampleIntervalMs: 100,
    preWindowMs: 0,
    postWindowMs: 0,
    timeoutMs: 1_000,
    sample: 'not a function',
  });
  expect(refusal.success).toBe(false);
  expect(refusal.error?.issues.map((issue) => issue.message)).toEqual([
    'availability sample must be a function',
  ]);
});
