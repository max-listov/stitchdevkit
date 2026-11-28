import { expect, test } from 'bun:test';
import { cleanupFailureMessage } from '../src/engine/stages/cleanup/report.ts';

/*
 * A cleanup stops before the next item of its plan, and the revalidation that stops it may have
 * found a different artifact changed. The refusal names both: the reader is sent to the artifact
 * that changed, not only to the one nothing touched.
 */

const base = { status: 'partial', planId: 'rgp1_plan', refusals: [] };

test('a refusal about the artifact it stopped at reads as before', () => {
  expect(
    cleanupFailureMessage({
      ...base,
      failedArtifactId: 'release-a',
      failure: { artifactId: 'release-a', cause: 'dirty content' },
    }),
  ).toBe('Release cleanup partial: release-a: dirty content');
});

test('a refusal caused by another artifact names the one that changed', () => {
  expect(
    cleanupFailureMessage({
      ...base,
      failedArtifactId: 'release-b',
      failure: {
        artifactId: 'evidence-log',
        cause: 'artifact identity changed after retention inventory',
      },
    }),
  ).toBe(
    'Release cleanup partial: release-b (stopped before it): evidence-log: artifact identity changed after retention inventory',
  );
});

test('a plan that went stale before any item names the plan', () => {
  expect(
    cleanupFailureMessage({
      ...base,
      status: 'stale-plan',
      failedArtifactId: null,
      failure: null,
      refusals: [],
    }),
  ).toBe('Release cleanup stale-plan: rgp1_plan');
});
