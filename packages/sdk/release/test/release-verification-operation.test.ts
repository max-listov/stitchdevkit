import { describe, expect, test } from 'bun:test';
import {
  ReleaseCommandResultSchema,
  ReleaseVerificationSchema,
} from 'stitchdevkit/release';
import type { ReleaseVerificationOperation } from '../src/engine/verification-operation.ts';
import { failedReleaseResult, formatReleaseResult } from '../src/release/result.ts';

const operations: ReleaseVerificationOperation[] = [
  { id: 'database', durationMs: 1561 },
  { id: 'output-integrity', durationMs: 4640 },
  { id: 'process-stability', durationMs: 1380 },
  { id: 'probes', durationMs: 421 },
  { id: 'logs', durationMs: 61 },
  { id: 'public-probes', durationMs: 1060 },
];
const sha = '1'.repeat(40);
const native = ReleaseVerificationSchema.parse({
  sha,
  verifiedAt: '2026-10-03T11:46:02.934Z',
  logWindow: 'activation',
  runtime: { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) },
  capabilities: {},
  processes: {},
  processActions: {},
  processDecisions: {},
  processBindings: {},
  processActivation: null,
  probes: {},
  plan: null,
  operations,
});
const operator = ReleaseCommandResultSchema.parse({
  ...failedReleaseResult({
    command: 'deploy',
    sha,
    transport: 'direct',
    startedAt: new Date(),
    error: new Error('original operator refusal'),
  }),
  status: 'succeeded',
  failure: null,
  verificationOperations: native.operations,
  invocationId: '03053898-1571-4172-934b-d9e9fe7d0f32',
  observation: {
    schemaVersion: 1,
    projectId: 'fixture',
    deploymentId: 'primary',
    environment: 'production',
  },
});

describe('verification operations across full native and operator contracts', () => {
  test('accepts all six measured operations through root SDK and formatting', () => {
    expect(operator.verificationOperations).toEqual(operations);
    expect(formatReleaseResult(operator)).toContain('public-probes=1.1s');
  });
  for (const { name, badOperation, field } of [
    {
      name: 'unknown operation',
      badOperation: { id: 'unsupported-operation', durationMs: 1060 },
      field: 'id',
    },
    {
      name: 'negative duration',
      badOperation: { id: 'public-probes', durationMs: -1 },
      field: 'durationMs',
    },
  ]) {
    test(`rejects ${name} in both complete aggregates`, () => {
      const invalid = [...operations.slice(0, 5), badOperation];
      const report = ReleaseVerificationSchema.safeParse({
        ...native,
        operations: invalid,
      });
      const result = ReleaseCommandResultSchema.safeParse({
        ...operator,
        verificationOperations: invalid,
      });
      expect(report.success).toBeFalse();
      expect(result.success).toBeFalse();
      if (report.success || result.success) throw new Error('Invalid aggregate accepted');
      expect(report.error.issues[0]?.path).toEqual(['operations', 5, field]);
      expect(result.error.issues[0]?.path).toEqual(['verificationOperations', 5, field]);
    });
  }
  for (const compatible of [
    operations.slice(0, 5),
    [],
    [{ id: 'public-probes', durationMs: 0 }],
  ]) {
    test(`preserves explicit compatible operation arrays ${JSON.stringify(compatible)}`, () => {
      expect(
        ReleaseVerificationSchema.safeParse({ ...native, operations: compatible })
          .success,
      ).toBeTrue();
      expect(
        ReleaseCommandResultSchema.safeParse({
          ...operator,
          verificationOperations: compatible,
        }).success,
      ).toBeTrue();
    });
  }
  for (const missing of [undefined, null]) {
    test(`does not invent an absent operation array (${missing})`, () => {
      expect(
        ReleaseVerificationSchema.safeParse({ ...native, operations: missing }).success,
      ).toBeFalse();
      expect(
        ReleaseCommandResultSchema.safeParse({
          ...operator,
          verificationOperations: missing,
        }).success,
      ).toBeFalse();
    });
  }
});
