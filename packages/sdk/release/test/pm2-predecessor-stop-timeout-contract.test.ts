import { describe, expect, test } from 'bun:test';
import { requiredPm2StopTimeoutMs } from '../src/adapters/pm2-predecessor-stop-timeout.ts';
import { minimalFailedActivationCheckpoint } from '../src/engine/stages/activation-failure-checkpoint.ts';
import {
  ProcessActivationEvidenceSchema,
  ProcessActivationFailure,
  ProcessActivationIntentSchema,
  validateSuccessfulProcessActivation,
} from '../src/process/process-activation.ts';
import {
  type ProcessActivationOperationTiming,
  ProcessActivationOperationTimingSchema,
} from '../src/process/process-activation-stop.ts';
import {
  type ProcessPredecessorStopTimeout,
  ProcessPredecessorStopTimeoutSchema,
} from '../src/process/process-activation-stop-timeout.ts';

type Purpose = Parameters<typeof requiredPm2StopTimeoutMs>[0];
const forwardPurposes: Purpose[] = [undefined, 'activation'];
const restorePurposes: Purpose[] = ['rollback', 'recovery'];
const checkedAt = '2026-10-14T10:00:00.000Z';

function unknownTimeoutRefusal(): ProcessPredecessorStopTimeout {
  return {
    name: 'backend',
    pid: null,
    pmId: null,
    releaseSha: null,
    generationDigest: null,
    instanceDigest: null,
    instance: null,
    declaredTimeoutMs: null,
    effectiveTimeoutMs: null,
    requiredTimeoutMs: 120_000,
    source: 'unknown',
    verdict: 'refused',
    refusal: 'pm2-predecessor-stop-timeout-instance-unproven',
    checkedAt,
    commandIssued: false,
  };
}

describe('the predecessor stop-window contract', () => {
  test.each(forwardPurposes)(
    'forward purpose %p preserves the older budget and checks a longer successor budget',
    (purpose) => {
      expect(requiredPm2StopTimeoutMs(purpose, {}, { stopTimeoutMs: 120_000 })).toBe(
        120_000,
      );
      expect(
        requiredPm2StopTimeoutMs(
          purpose,
          { stopTimeoutMs: 120_000 },
          { stopTimeoutMs: 6_000 },
        ),
      ).toBe(120_000);
      expect(
        requiredPm2StopTimeoutMs(
          purpose,
          { stopTimeoutMs: 6_000 },
          { stopTimeoutMs: 120_000 },
        ),
      ).toBe(120_000);
      expect(requiredPm2StopTimeoutMs(purpose, { stopTimeoutMs: 6_000 }, {})).toBe(6_000);
      expect(requiredPm2StopTimeoutMs(purpose, {}, {})).toBeUndefined();
    },
  );

  test.each(restorePurposes)(
    '%p stops the current generation under its own budget without borrowing the restored budget',
    (purpose) => {
      expect(
        requiredPm2StopTimeoutMs(
          purpose,
          { stopTimeoutMs: 6_000 },
          { stopTimeoutMs: 120_000 },
        ),
      ).toBe(6_000);
      expect(
        requiredPm2StopTimeoutMs(purpose, {}, { stopTimeoutMs: 120_000 }),
      ).toBeUndefined();
      expect(
        requiredPm2StopTimeoutMs(
          purpose,
          { stopTimeoutMs: 120_000 },
          { stopTimeoutMs: 6_000 },
        ),
      ).toBe(120_000);
    },
  );

  test('parsing a historical inspect operation preserves its exact recorded shape', () => {
    const historical: ProcessActivationOperationTiming = {
      id: 'inspect',
      durationMs: 17,
    };
    const parsed = ProcessActivationOperationTimingSchema.parse(historical);
    expect(parsed).toEqual(historical);
    expect(Object.hasOwn(parsed, 'predecessorStopTimeouts')).toBe(false);
    const evidence = ProcessActivationEvidenceSchema.parse({
      schemaVersion: 1,
      planDigest: 'b'.repeat(64),
      selectedProcesses: [],
      actions: {},
      bindings: {},
      before: {},
      after: {},
      operations: [historical],
      activatedAt: checkedAt,
    });
    expect(evidence.operations).toEqual([historical]);
  });

  test('unknown observations stay null and admission evidence cannot claim a stop command', () => {
    const record = unknownTimeoutRefusal();
    const parsed = ProcessPredecessorStopTimeoutSchema.parse(
      JSON.parse(JSON.stringify(record)),
    );
    expect(parsed).toEqual(record);
    expect(parsed.effectiveTimeoutMs).toBeNull();
    expect(parsed.source).toBe('unknown');
    const commandIssued = ProcessPredecessorStopTimeoutSchema.safeParse({
      ...record,
      commandIssued: true,
    });
    expect(commandIssued.success).toBe(false);
    if (commandIssued.success) throw new Error('Admission allowed a stop-command claim');
    expect(commandIssued.error.issues.map((issue) => issue.path)).toContainEqual([
      'commandIssued',
    ]);
  });

  test('the failure checkpoint retains the refusal and cannot become successful activation', () => {
    const refusal = unknownTimeoutRefusal();
    const operation = ProcessActivationOperationTimingSchema.parse({
      id: 'inspect',
      durationMs: 3,
      predecessorStopTimeouts: [refusal],
    });
    const failure = new ProcessActivationFailure('Predecessor stop window unproven', {
      actions: { backend: 'reconcile' },
      after: {},
      observation: 'unknown',
      operations: [operation],
      progress: {
        predecessorStop: 'not-attempted',
        candidateStart: 'not-attempted',
        currentSwitch: 'not-attempted',
        activationCompleted: false,
      },
    });
    const checkpoint = minimalFailedActivationCheckpoint({
      intent: ProcessActivationIntentSchema.parse({
        schemaVersion: 1,
        planDigest: 'b'.repeat(64),
        selectedProcesses: ['backend'],
        actions: failure.result.actions,
        intendedBindings: {},
        previousBindings: {},
        before: {},
        createdAt: checkedAt,
      }),
      result: failure.result,
      currentSwitched: false,
      cause: failure,
    });
    const retained = ProcessActivationEvidenceSchema.parse(
      JSON.parse(JSON.stringify(checkpoint)),
    );
    expect(retained.operations).toEqual([operation]);
    expect(retained.operations[0]?.predecessorStopTimeouts).toEqual([refusal]);
    expect(retained.progress?.predecessorStop).toBe('not-attempted');
    expect(retained.progress?.candidateStart).toBe('not-attempted');
    expect(retained.observation).toBe('unknown');
    expect(() =>
      validateSuccessfulProcessActivation({
        processOutputs: {},
        expectedSelectedProcesses: ['backend'],
        evidence: retained,
      }),
    ).toThrow('Process activation is unfinished');
  });
});
