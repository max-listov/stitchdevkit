import { z } from 'zod';
import { canonicalDigestPure } from '../../../src/canonical-digest-pure.ts';
import { CanonicalJsonLimitError } from '../../../src/canonical-serialization.ts';
import { TargetBindingStrategySchema } from '../../../src/release-availability.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import {
  ProcessActivationOperationOrder,
  type ProcessActivationOperationTiming,
  ProcessActivationOperationTimingSchema,
  type ProcessActivationProgress,
  ProcessActivationProgressSchema,
  type ProcessPredecessorRetirement,
  ProcessPredecessorRetirementSchema,
} from './process-activation-stop.ts';
import {
  ActivationSetIdentitySchema,
  PredecessorProcessBindingMapSchema,
  ProcessNameSchema,
  type ReleaseProcessAction,
  ReleaseProcessActionMapSchema,
  ReleaseProcessBindingMapSchema,
  ReleaseProcessDecisionMapSchema,
  type ReleaseProcessSnapshot,
  ReleaseProcessSnapshotMapSchema,
  sameProcessStartTime,
} from './process-binding.ts';

/**
 * When a handoff's target became ready, each time traffic moved and when the previous processes
 * stopped. A switch that moves traffic through a traffic switch also names each service it moved,
 * the target it moved to, the one it left and what the left target's drain completed and forced;
 * a router that moves traffic another way names none.
 */
export const ProcessActivationTimelineSchema = z.object({
  targetReadyAt: UtcInstantSchema.nullable(),
  trafficSwitches: z
    .array(
      z.object({
        generation: z.enum(['candidate', 'final']),
        observedAt: UtcInstantSchema,
        services: z
          .array(
            z.object({
              service: z.string().min(1),
              target: z.string().min(1),
              previous: z.string().min(1).nullable(),
              drain: z
                .object({
                  completed: z.number().int().nonnegative(),
                  forced: z.number().int().nonnegative(),
                })
                .nullable(),
            }),
          )
          .optional(),
      }),
    )
    .max(2),
  trafficPauses: z
    .array(
      z.object({
        service: z.string().min(1),
        pausedAt: UtcInstantSchema,
        resumedAt: UtcInstantSchema,
        pausedMs: z.number().int().nonnegative(),
        released: z.number().int().nonnegative(),
        drain: z
          .object({
            completed: z.number().int().nonnegative(),
            forced: z.number().int().nonnegative(),
          })
          .nullable(),
      }),
    )
    .optional(),
  oldProcessStops: z.record(ProcessNameSchema, UtcInstantSchema),
});

export type ProcessActivationTimeline = z.infer<typeof ProcessActivationTimelineSchema>;

const PreviousShasSchema = z
  .array(GitShaSchema)
  .min(1)
  .superRefine((values, context) => {
    const canonical = [...new Set(values)].sort();
    if (
      canonical.length !== values.length ||
      canonical.some((value, index) => value !== values[index])
    ) {
      context.addIssue({
        code: 'custom',
        message: 'previous SHAs must be unique and canonically sorted',
      });
    }
  });

export const ProcessActivationEvidenceCommonShape = {
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  planDigest: Sha256HexSchema,
  targetBindingStrategy: TargetBindingStrategySchema.default('disruptive'),
  selectedProcesses: z.array(ProcessNameSchema).superRefine((values, context) => {
    const canonical = [...new Set(values)].sort();
    if (
      canonical.length !== values.length ||
      canonical.some((value, index) => value !== values[index])
    ) {
      context.addIssue({
        code: 'custom',
        message: 'selected processes must be unique and canonically sorted',
      });
    }
  }),
  actions: ReleaseProcessActionMapSchema,
  decisions: ReleaseProcessDecisionMapSchema.default({}),
  /** Supervisor-native observed state, retained especially on failed activation. */
  supervisorStates: z.record(ProcessNameSchema, z.string().min(1)).optional(),
  operations: z
    .array(ProcessActivationOperationTimingSchema)
    .max(ProcessActivationOperationOrder.length)
    .superRefine((operations, context) => {
      for (const [index, operation] of operations.entries()) {
        if (operation.id !== ProcessActivationOperationOrder[index]) {
          context.addIssue({
            code: 'custom',
            message: 'process activation operations must use canonical order',
          });
        }
      }
    }),
  progress: ProcessActivationProgressSchema.optional(),
  predecessorRetirement: ProcessPredecessorRetirementSchema.optional(),
  observation: z.enum(['complete', 'unknown']).optional(),
  observationFailure: z.string().min(1).max(512).optional(),
  /** Failure retiring a standby candidate after the final generation is already serving. */
  cleanupFailure: z.string().min(1).max(512).optional(),
  handoff: z
    .discriminatedUnion('mode', [
      z.object({
        mode: z.literal('target-binding'),
        previousShas: PreviousShasSchema,
        targetSha: GitShaSchema,
        states: z.tuple([
          z.literal('old-serving'),
          z.literal('target-starting'),
          z.literal('target-ready'),
          z.literal('traffic-switched'),
          z.literal('old-stopped'),
        ]),
      }),
      z.object({
        mode: z.literal('switch-pause'),
        previousShas: PreviousShasSchema,
        targetSha: GitShaSchema,
        states: z.tuple([
          z.literal('old-serving'),
          z.literal('traffic-paused'),
          z.literal('old-stopped'),
          z.literal('target-starting'),
          z.literal('target-ready'),
          z.literal('traffic-resumed'),
        ]),
      }),
    ])
    .nullable()
    .default(null),
  timeline: ProcessActivationTimelineSchema.nullable().default(null),
  servingGeneration: z.enum(['previous', 'target', 'unknown']).nullable().default(null),
  interruptionMs: z.number().int().nonnegative().nullable().default(null),
  activatedAt: UtcInstantSchema,
};

export function refineProcessActivationEvidence(
  evidence: {
    schemaVersion: 1 | 2;
    targetBindingStrategy: string;
    selectedProcesses: string[];
    actions: Record<string, ReleaseProcessAction>;
    bindings: Record<string, { sha: string }>;
    activationSet: { bindings: Record<string, unknown> } | null;
    before: Record<string, { releaseSha: string }>;
    handoff: { previousShas: string[]; targetSha: string } | null;
  },
  context: z.RefinementCtx,
): void {
  if (evidence.schemaVersion === 2 && evidence.activationSet === null) {
    context.addIssue({
      code: 'custom',
      path: ['activationSet'],
      message: 'process activation v2 requires activation-set identity',
    });
  }
  if (evidence.activationSet) {
    try {
      if (
        canonicalDigestPure(evidence.activationSet.bindings) !==
        canonicalDigestPure(evidence.bindings)
      ) {
        context.addIssue({
          code: 'custom',
          path: ['activationSet', 'bindings'],
          message: 'activation-set bindings differ from process activation bindings',
        });
      }
    } catch (error) {
      if (error instanceof CanonicalJsonLimitError) {
        context.addIssue({
          code: 'custom',
          path: ['activationSet', 'bindings'],
          message: `process activation bindings are not canonical JSON: ${error.reason}`,
        });
      } else {
        throw error;
      }
    }
  }
  const changedBindings = evidence.selectedProcesses.flatMap((name) => {
    if (evidence.actions[name] !== 'reconcile') return [];
    const before = evidence.before[name];
    const binding = evidence.bindings[name];
    if (!before || !binding || before.releaseSha === binding.sha) return [];
    return [{ before, binding }];
  });
  if (changedBindings.length === 0) return;
  if (evidence.targetBindingStrategy === 'zero-downtime' && !evidence.handoff) {
    context.addIssue({
      code: 'custom',
      path: ['handoff'],
      message: 'zero-downtime target-binding change requires handoff evidence',
    });
  }
  if (evidence.handoff) {
    const previousShas = [
      ...new Set(Object.values(evidence.before).map(({ releaseSha }) => releaseSha)),
    ].sort();
    const targetShas = new Set(changedBindings.map(({ binding }) => binding.sha));
    if (
      previousShas.length !== evidence.handoff.previousShas.length ||
      previousShas.some((sha, index) => sha !== evidence.handoff?.previousShas[index])
    ) {
      context.addIssue({
        code: 'custom',
        path: ['handoff', 'previousShas'],
        message: 'handoff previous SHAs differ from the observed serving set',
      });
    }
    if (!targetShas.has(evidence.handoff.targetSha)) {
      context.addIssue({
        code: 'custom',
        path: ['handoff', 'targetSha'],
        message: 'handoff target SHA differs from intended process binding',
      });
    }
  }
}

export const ProcessActivationEvidenceSchema = z
  .object({
    ...ProcessActivationEvidenceCommonShape,
    bindings: ReleaseProcessBindingMapSchema,
    /** Canonical identity of the complete logical release plus exact live bindings. */
    activationSet: ActivationSetIdentitySchema.nullable().default(null),
    before: ReleaseProcessSnapshotMapSchema,
    after: ReleaseProcessSnapshotMapSchema,
    predecessorBindings: PredecessorProcessBindingMapSchema.optional(),
  })
  .superRefine(refineProcessActivationEvidence);
export type ProcessActivationEvidence = z.infer<typeof ProcessActivationEvidenceSchema>;

export const ProcessActivationIntentSchema = z.object({
  schemaVersion: z.literal(1),
  planDigest: Sha256HexSchema,
  targetBindingStrategy: TargetBindingStrategySchema.default('disruptive'),
  selectedProcesses: z.array(ProcessNameSchema),
  actions: ReleaseProcessActionMapSchema,
  decisions: ReleaseProcessDecisionMapSchema.default({}),
  intendedBindings: ReleaseProcessBindingMapSchema,
  previousBindings: ReleaseProcessBindingMapSchema,
  before: ReleaseProcessSnapshotMapSchema,
  createdAt: UtcInstantSchema,
});
export type ProcessActivationIntent = z.infer<typeof ProcessActivationIntentSchema>;

export function assertExactKeys(
  label: string,
  expected: readonly string[],
  value: Record<string, unknown>,
): void {
  const sortedExpected = [...expected].sort();
  const actual = Object.keys(value).sort();
  if (
    actual.length !== sortedExpected.length ||
    actual.some((name, index) => name !== sortedExpected[index])
  ) {
    throw new Error(`${label} keys differ: ${actual.join(', ')}`);
  }
}

function assertKnownKeys(
  label: string,
  expected: string[],
  value: Record<string, unknown>,
): void {
  const known = new Set(expected);
  for (const name of Object.keys(value)) {
    if (!known.has(name)) throw new Error(`${label} contains unknown process: ${name}`);
  }
}

export function validateSuccessfulProcessActivation(input: {
  processOutputs: Record<string, string[]>;
  expectedSelectedProcesses: string[];
  planDigest?: string;
  evidence: ProcessActivationEvidence;
}): void {
  if (input.evidence.progress && !input.evidence.progress.activationCompleted) {
    throw new Error('Process activation is unfinished');
  }
  const names = Object.keys(input.processOutputs).sort();
  const expectedSelected = [...input.expectedSelectedProcesses].sort();
  const actualSelected = [...input.evidence.selectedProcesses].sort();
  if (
    expectedSelected.length !== actualSelected.length ||
    expectedSelected.some((name, index) => name !== actualSelected[index])
  ) {
    throw new Error('Process activation selection differs from expected plan');
  }
  const known = new Set(names);
  for (const name of actualSelected) {
    if (!known.has(name)) throw new Error(`Process selection is unknown: ${name}`);
  }
  if (input.planDigest && input.evidence.planDigest !== input.planDigest) {
    throw new Error('Process activation plan digest differs');
  }
  assertExactKeys('Process action', names, input.evidence.actions);
  if (Object.keys(input.evidence.decisions).length > 0) {
    assertExactKeys('Process decision', names, input.evidence.decisions);
  }
  assertExactKeys('Process binding', names, input.evidence.bindings);
  assertExactKeys('Process post-activation snapshot', names, input.evidence.after);
  assertKnownKeys('Process pre-activation snapshot', names, input.evidence.before);
  const selected = new Set(input.evidence.selectedProcesses);
  for (const name of names) {
    const action = input.evidence.actions[name];
    const binding = input.evidence.bindings[name];
    const after = input.evidence.after[name];
    if (!action || !binding || !after) {
      throw new Error(`Process activation evidence is incomplete: ${name}`);
    }
    const decision = input.evidence.decisions[name];
    if (decision && decision.action !== action) {
      throw new Error(`Process decision contradicts action: ${name}`);
    }
    if (!selected.has(name) && action !== 'skip') {
      throw new Error(`Process action contradicts selection: ${name}`);
    }
    const expectedOutputs = [...(input.processOutputs[name] ?? [])].sort();
    const actualOutputs = Object.keys(binding.outputs).sort();
    if (
      expectedOutputs.length !== actualOutputs.length ||
      expectedOutputs.some((output, index) => output !== actualOutputs[index])
    ) {
      throw new Error(`Process binding outputs differ: ${name}`);
    }
    if (
      after.status !== 'online' ||
      !after.definitionCanonical ||
      after.releaseSha !== binding.sha ||
      after.releaseRoot !== binding.releaseRoot
    ) {
      throw new Error(`Process snapshot differs from binding: ${name}`);
    }
    if (action === 'skip') {
      const before = input.evidence.before[name];
      if (
        !before ||
        before.pid !== after.pid ||
        before.restartCount !== after.restartCount ||
        before.startedAt !== after.startedAt ||
        !sameProcessStartTime(before, after)
      ) {
        throw new Error(`Skipped process instance changed: ${name}`);
      }
    }
  }
}

export interface ProcessActivationResult {
  actions: Record<string, ReleaseProcessAction>;
  after: Record<string, ReleaseProcessSnapshot>;
  observation: 'complete' | 'unknown';
  observationFailure?: string;
  /** Non-fatal failure cleaning up standby units after final is already serving. */
  cleanupFailure?: string;
  progress?: ProcessActivationProgress;
  predecessorRetirement?: ProcessPredecessorRetirement;
  supervisorStates?: Record<string, string>;
  operations?: ProcessActivationOperationTiming[];
  handoff?: z.infer<typeof ProcessActivationEvidenceSchema>['handoff'];
  timeline?: z.infer<typeof ProcessActivationEvidenceSchema>['timeline'];
  /** Positively observed traffic ownership after a handoff or its recovery. */
  servingGeneration?: 'previous' | 'target' | 'unknown';
  interruptionMs?: number | null;
}

export class ProcessActivationFailure extends Error {
  readonly result: ProcessActivationResult;

  constructor(message: string, result: ProcessActivationResult, options?: ErrorOptions) {
    super(
      options?.cause === undefined
        ? message
        : `${message}: ${describeFailure(options.cause)}`,
      options,
    );
    this.name = 'ProcessActivationFailure';
    this.result = result;
  }
}

export function processActivationFailureRequiresRollback(
  error: unknown,
): error is ProcessActivationFailure {
  return (
    error instanceof ProcessActivationFailure &&
    error.result.servingGeneration !== 'previous'
  );
}
