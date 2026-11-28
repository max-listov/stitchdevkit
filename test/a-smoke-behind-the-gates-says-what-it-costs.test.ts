import { expect, test } from 'bun:test';
import { describeAfterGates } from '../scripts/release-transaction/gate-run.ts';

test('a command moved behind the gates says how long the gates have left under each budget', () => {
  const line = describeAfterGates({
    name: 'bun run release:smoke',
    refusal: '9.49 GiB available in a slice, 9.50 GiB needed for both',
    elapsedSeconds: 28,
    seconds: 57,
  });
  expect(line).toStartWith(
    '→ bun run release:smoke runs after the gates: 9.49 GiB available in a slice, 9.50 GiB needed for both.',
  );
  /* 600 − 45 − 28 − 57 and 300 − 45 − 28 − 57. */
  expect(line).toContain('the gates have 470 s from now when the run is whole');
  expect(line).toContain('170 s when it selects');
  expect(line).toContain('release-budget-exceeded');
});

test('a release already past a budget is told it has nothing left, never a negative time', () => {
  const line = describeAfterGates({
    name: 'bun run release:smoke',
    refusal: 'short',
    elapsedSeconds: 240,
    seconds: 57,
  });
  expect(line).toContain('258 s from now when the run is whole and 0 s when it selects');
});
