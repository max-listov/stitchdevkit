import { describe, expect, test } from 'bun:test';
import { CleanupReportSchema } from '../src/engine/cleanup-schema.ts';

/*
 * The report a deployed writer generation produces: suites before the
 * maintenance reference existed never wrote the key, and node readers keep
 * parsing receipts and attempts those writers still emit.
 */
const historicalReport = {
  mode: 'completed',
  intentId: null,
  inspectedReleases: 1,
  retainedReleases: 1,
  removedReleases: 0,
  interruptedCandidatesRemoved: 0,
  temporaryLinkRemoved: false,
  operations: [
    { id: 'inventory', durationMs: 2 },
    { id: 'release-removal', durationMs: 0 },
    { id: 'interrupted-candidates', durationMs: 0 },
    { id: 'temporary-link', durationMs: 0 },
    { id: 'prepare-cache', durationMs: 0 },
    { id: 'runtime-state', durationMs: 0 },
  ],
};

describe('cleanup report evidence reference', () => {
  test('an absent key reads as no published reference', () => {
    expect(CleanupReportSchema.parse(historicalReport).evidenceReference).toBe(null);
  });

  test('present values keep their meaning and their shape', () => {
    expect(
      CleanupReportSchema.parse({ ...historicalReport, evidenceReference: null })
        .evidenceReference,
    ).toBe(null);
    const reference = `nmr1_${'A'.repeat(43)}`;
    expect(
      CleanupReportSchema.parse({ ...historicalReport, evidenceReference: reference })
        .evidenceReference,
    ).toBe(reference);
    expect(() =>
      CleanupReportSchema.parse({ ...historicalReport, evidenceReference: 'nrr1_wrong' }),
    ).toThrow();
  });
});
