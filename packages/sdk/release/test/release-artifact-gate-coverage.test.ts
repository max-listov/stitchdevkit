import { expect, test } from 'bun:test';
import { FULL_PROJECT_GATE } from '../src/contract/commands.ts';
import { assertArtifactGatesCoverPlan } from '../src/engine/stages/prepare-transport-evidence.ts';

/*
 * The receiving node plans from its own committed configuration, and the receipt names what the
 * producer ran. The receipt must cover the plan, or carry the whole project gate.
 */
test('an artifact gated by every gate the plan names is accepted, and so is one gated by more', () => {
  assertArtifactGatesCoverPlan(['lint', 'unit'], ['lint', 'unit']);
  assertArtifactGatesCoverPlan(['unit'], ['lint', 'unit']);
  assertArtifactGatesCoverPlan([], []);
});

test('an artifact gated by the whole project gate covers any plan', () => {
  assertArtifactGatesCoverPlan(['lint', 'unit', 'e2e'], [FULL_PROJECT_GATE]);
  assertArtifactGatesCoverPlan(undefined, [FULL_PROJECT_GATE]);
});

test('a plan the receipt does not cover names every gate it lacks', () => {
  expect(() => assertArtifactGatesCoverPlan(['lint', 'unit', 'e2e'], ['unit'])).toThrow(
    'release-artifact-refused: artifact-gates-missing: the artifact was gated by unit and this release plans lint, e2e as well',
  );
  expect(() => assertArtifactGatesCoverPlan(['unit'], [])).toThrow(
    'the artifact was gated by no gate',
  );
});

test('a release with no plan asks for the whole project gate', () => {
  expect(() => assertArtifactGatesCoverPlan(undefined, ['unit'])).toThrow(
    `this release plans ${FULL_PROJECT_GATE} as well`,
  );
});
