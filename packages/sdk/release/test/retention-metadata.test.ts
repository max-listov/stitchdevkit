import { describe, expect, test } from 'bun:test';
import {
  ReleaseMetadataSchema,
  ReleaseRetentionMetadataSchema,
} from '../src/engine/evidence-schema.ts';

/*
 * The shape a release published by 0.2.16 left on disk: process activation
 * evidence without `operations`, which 0.2.17 introduced.
 *
 * Reachable only on the failure path. Cleanup runs last, so a successful
 * release has already activated and cleanup reads metadata this suite just
 * wrote. Metadata from an older suite is read only when the gate fails and the
 * previous release is still the active one — which is why the defect survived
 * every green deploy and surfaced on someone else's broken gate.
 */
const historicalActivation = {
  schemaVersion: 1,
  planDigest: 'a'.repeat(64),
  selectedProcesses: ['example-api'],
  actions: { 'example-api': 'reconcile' },
  bindings: {},
  before: {},
  after: {},
  activatedAt: '2026-08-10T00:00:00.000Z',
};

const historicalMetadata = {
  sha: 'b'.repeat(40),
  preparedAt: '2026-08-10T00:00:00.000Z',
  processActivation: historicalActivation,
  processActivationIntent: null,
};

describe('retention metadata boundary', () => {
  test('rejects retired activation v1 instead of inventing current fields', () => {
    expect(
      ReleaseRetentionMetadataSchema.safeParse(historicalMetadata).success,
    ).toBeFalse();
  });

  test('keeps current candidate metadata strict about the same field', () => {
    const current = ReleaseMetadataSchema.safeParse({
      ...historicalMetadata,
      runtime: { name: 'bun', version: '1.3.14', lockfileSha256: '0'.repeat(64) },
      logOffsets: null,
      preflightProbes: {},
      gateEvidence: null,
    });
    expect(current.success).toBeFalse();
  });
});
