import { Pm2TemporaryProcessEvidenceSchema } from '../../process/pm2-temporary-process-contract.ts';
import {
  ProcessActivationEvidenceSchema,
  type ProcessActivationIntent,
  type ProcessActivationResult,
} from '../../process/process-activation.ts';
import {
  ProcessActivationOperationOrder,
  type ProcessActivationOperationTiming,
  ProcessActivationOperationTimingSchema,
  ProcessActivationProgressSchema,
  ProcessPredecessorRetirementSchema,
} from '../../process/process-activation-stop.ts';

/** An invalid adapter observation cannot replace the original failure or invent successful activation. */
export function minimalFailedActivationCheckpoint(input: {
  intent: ProcessActivationIntent;
  result?: ProcessActivationResult;
  currentSwitched: boolean;
  cause: unknown;
}) {
  const interruption = ProcessActivationEvidenceSchema.shape.interruptionMs.safeParse(
    input.result?.interruptionMs,
  );
  const operations: ProcessActivationOperationTiming[] = [];
  for (const raw of input.result?.operations ?? []) {
    const parsed = ProcessActivationOperationTimingSchema.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.id !== ProcessActivationOperationOrder[operations.length]
    )
      break;
    operations.push(parsed.data);
  }
  const progress = ProcessActivationProgressSchema.safeParse(input.result?.progress);
  const retirement = ProcessPredecessorRetirementSchema.safeParse(
    input.result?.predecessorRetirement,
  );
  const temporary = Pm2TemporaryProcessEvidenceSchema.safeParse(
    input.result?.temporaryProcesses,
  );
  return ProcessActivationEvidenceSchema.parse({
    schemaVersion: 1,
    planDigest: input.intent.planDigest,
    targetBindingStrategy: input.intent.targetBindingStrategy,
    selectedProcesses: input.intent.selectedProcesses,
    actions: input.intent.actions,
    decisions: input.intent.decisions,
    bindings: {},
    before: input.intent.before,
    after: {},
    predecessorBindings: input.intent.previousBindings,
    ...(retirement.success ? { predecessorRetirement: retirement.data } : {}),
    ...(temporary.success ? { temporaryProcesses: temporary.data } : {}),
    operations,
    observation: 'unknown',
    observationFailure: `Activation checkpoint refused: ${String(input.cause)}`.slice(
      0,
      512,
    ),
    progress: {
      ...(progress.success
        ? progress.data
        : { candidateStart: 'unknown', currentSwitch: 'unknown' }),
      ...(input.currentSwitched ? { currentSwitch: 'completed' } : {}),
      activationCompleted: false,
    },
    interruptionMs: interruption.success ? interruption.data : null,
    activatedAt: new Date().toISOString(),
  });
}
