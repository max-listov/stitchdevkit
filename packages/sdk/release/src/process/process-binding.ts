import path from 'node:path';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { canonicalDigest, GitShaSchema, Sha256HexSchema } from '../../../src/index.ts';
import { ArtifactIdentitySchema } from '../artifact/hermetic-artifact.ts';
import { CANONICAL_RELEASE_ENV_NAMES } from '../contract/release-environment-prefix.ts';
import { RuntimeGenerationSchema } from '../runtime/generation-contract.ts';

export const ProcessNameSchema = z.string().min(1);
const ReleaseEnvironmentNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const ReleaseEnvironmentValueSchema = z
  .string()
  .max(4_096)
  .refine((value) => !/[\0\r\n]/.test(value), {
    error: 'release environment values cannot contain control line breaks',
  });
const FixedReleaseEnvironmentNames = new Set<string>(CANONICAL_RELEASE_ENV_NAMES.all);
const ReleaseEnvironmentSchema = z
  .record(ReleaseEnvironmentNameSchema, ReleaseEnvironmentValueSchema)
  .superRefine((value, context) => {
    if (Object.keys(value).length > 32) {
      context.addIssue({
        code: 'custom',
        message: 'release environment evidence is bounded to 32 entries',
      });
    }
    for (const name of Object.keys(value)) {
      if (name.startsWith('DEVKIT_RELEASE_') && !FixedReleaseEnvironmentNames.has(name)) {
        context.addIssue({
          code: 'custom',
          path: [name],
          message: 'unknown DevKit release environment name',
        });
      }
    }
  });
const OutputPathSchema = z
  .string()
  .min(1)
  .refine(
    (value) => !path.isAbsolute(value) && !value.split('/').includes('..'),
    'process output must stay inside its release root',
  );

const ReleaseProcessActionSchema = z.enum(['reconcile', 'reload', 'skip']);
export type ReleaseProcessAction = z.infer<typeof ReleaseProcessActionSchema>;

const ReleaseProcessDecisionReasonSchema = z.enum([
  'unselected',
  'unregistered',
  'unhealthy',
  'definition-drift',
  'target-binding-change',
  'verified-same-target',
  'same-target-refresh',
]);
const ReleaseProcessDecisionSchema = z
  .object({
    action: ReleaseProcessActionSchema,
    reason: ReleaseProcessDecisionReasonSchema,
  })
  .superRefine((decision, context) => {
    const expectedAction =
      decision.reason === 'unselected' || decision.reason === 'verified-same-target'
        ? 'skip'
        : decision.reason === 'same-target-refresh'
          ? 'reload'
          : 'reconcile';
    if (decision.action !== expectedAction) {
      context.addIssue({
        code: 'custom',
        message: `${decision.reason} requires ${expectedAction}`,
      });
    }
  });
export type ReleaseProcessDecision = z.infer<typeof ReleaseProcessDecisionSchema>;

export const ReleaseProcessBindingSchema = z.object({
  sha: GitShaSchema,
  releaseRoot: absolutePath('process release root must be absolute'),
  outputs: z.record(OutputPathSchema, Sha256HexSchema),
  /** Bounded engine-owned identity environment for this exact process binding. */
  releaseEnvironment: ReleaseEnvironmentSchema.optional(),
  runtimeGeneration: RuntimeGenerationSchema.optional(),
  /** Exact supervisor definition installed for this immutable binding. */
  supervisorDefinitionSha256: Sha256HexSchema.optional(),
  observationIdentity: z
    .strictObject({
      componentId: z.string().regex(/^[a-z0-9-]+$/),
      targetId: z.string().regex(/^[a-z0-9-]+$/),
      artifact: ArtifactIdentitySchema,
    })
    .optional(),
});
export type ReleaseProcessBinding = z.infer<typeof ReleaseProcessBindingSchema>;

export const ProcessStartTimeSchema = z.union([
  z.strictObject({
    status: z.literal('known'),
    value: z.number().int().nonnegative(),
    domain: z.literal('unix-epoch'),
    unit: z.literal('milliseconds'),
  }),
  z.strictObject({
    status: z.literal('known'),
    value: z.number().int().nonnegative(),
    domain: z.literal('monotonic'),
    unit: z.literal('microseconds'),
    bootId: z.uuid(),
  }),
  z.strictObject({
    status: z.literal('unknown'),
    reason: z.enum([
      'not-reported',
      'boot-identity-unavailable',
      'undeclared-clock-domain',
    ]),
    rawValue: z.number().int().nonnegative().optional(),
  }),
]);
export type ProcessStartTime = z.infer<typeof ProcessStartTimeSchema>;

const ProcessEpochStartEvidenceSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('known'),
    milliseconds: z.number().int().positive(),
    source: z.literal('systemd-exec-main-start-timestamp'),
  }),
  z.strictObject({ status: z.literal('unavailable'), reason: z.string().min(1) }),
]);
export type ProcessEpochStartEvidence = z.infer<typeof ProcessEpochStartEvidenceSchema>;

const CompatibleProcessStartTimeResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('known'), startTime: ProcessStartTimeSchema }),
  z.strictObject({
    status: z.literal('unknown'),
    startTime: ProcessStartTimeSchema,
  }),
  z.strictObject({
    status: z.literal('unsupported'),
    field: z.literal('startTime'),
    value: z.unknown(),
  }),
]);
type CompatibleProcessStartTimeResult = z.infer<
  typeof CompatibleProcessStartTimeResultSchema
>;

/**
 * Project a current or historical snapshot without guessing what its number means.
 *
 * `startedAt` predates clock metadata. It remains source-compatible on the live
 * snapshot, while this reader is the only supported way to turn historical
 * evidence into time semantics.
 */
export function readCompatibleProcessStartTime(
  raw: unknown,
): CompatibleProcessStartTimeResult {
  const snapshot = z
    .looseObject({
      startedAt: z.number().int().nonnegative(),
      startTime: z.unknown().optional(),
    })
    .safeParse(raw);
  if (!snapshot.success) {
    return CompatibleProcessStartTimeResultSchema.parse({
      status: 'unsupported',
      field: 'startTime',
      value: raw,
    });
  }
  if (snapshot.data.startTime === undefined) {
    return CompatibleProcessStartTimeResultSchema.parse({
      status: 'unknown',
      startTime: {
        status: 'unknown',
        reason: 'undeclared-clock-domain',
        rawValue: snapshot.data.startedAt,
      },
    });
  }
  const startTime = ProcessStartTimeSchema.safeParse(snapshot.data.startTime);
  if (!startTime.success) {
    return CompatibleProcessStartTimeResultSchema.parse({
      status: 'unsupported',
      field: 'startTime',
      value: snapshot.data.startTime,
    });
  }
  return CompatibleProcessStartTimeResultSchema.parse({
    status: startTime.data.status,
    startTime: startTime.data,
  });
}

export const ReleaseProcessSnapshotSchema = z
  .object({
    pid: z.number().int().nonnegative(),
    restartCount: z.number().int().nonnegative(),
    startedAt: z.number().int().nonnegative(),
    /** Typed clock evidence for `startedAt`; absent only on signed historical records. */
    startTime: ProcessStartTimeSchema.optional(),
    /** Stable wall-clock start reported with the same systemd process; absent on historical snapshots. */
    epochStart: ProcessEpochStartEvidenceSchema.optional(),
    status: z.string().min(1),
    cwd: z.string().min(1),
    executable: z.string().min(1),
    releaseSha: GitShaSchema,
    releaseRoot: absolutePath('snapshot release root must be absolute'),
    /** Bounded engine-owned identity environment observed on the live process. */
    releaseEnvironment: ReleaseEnvironmentSchema.optional(),
    runtimeGeneration: RuntimeGenerationSchema.optional(),
    /** SHA-256 of the exact live supervisor definition, when observable. */
    supervisorDefinitionSha256: Sha256HexSchema.optional(),
    definitionCanonical: z.boolean(),
  })
  .superRefine((snapshot, context) => {
    if (
      snapshot.startTime?.status === 'known' &&
      snapshot.startTime.value !== snapshot.startedAt
    ) {
      context.addIssue({
        code: 'custom',
        path: ['startTime', 'value'],
        message: 'typed process start value differs from startedAt',
      });
    }
    if (
      snapshot.startTime?.status === 'unknown' &&
      snapshot.startTime.rawValue !== undefined &&
      snapshot.startTime.rawValue !== snapshot.startedAt
    ) {
      context.addIssue({
        code: 'custom',
        path: ['startTime', 'rawValue'],
        message: 'unknown process start raw value differs from startedAt',
      });
    }
  });
export type ReleaseProcessSnapshot = z.infer<typeof ReleaseProcessSnapshotSchema>;

/** A measured wall-clock start, never a monotonic counter interpreted as epoch milliseconds. */
export function processSnapshotEpochStartMs(raw: unknown): number | null {
  const parsed = ReleaseProcessSnapshotSchema.safeParse(raw);
  if (!parsed.success || parsed.data.pid <= 0 || parsed.data.status !== 'online')
    return null;
  const read = readCompatibleProcessStartTime(parsed.data);
  if (read.status !== 'known' || read.startTime.status !== 'known') return null;
  if (read.startTime.domain === 'unix-epoch')
    return read.startTime.value > 0 ? read.startTime.value : null;
  return parsed.data.epochStart?.status === 'known'
    ? parsed.data.epochStart.milliseconds
    : null;
}

/** What identifies one run of a supervised process, whatever else is known about it. */
export interface ProcessInstanceTiming {
  pid: number | undefined;
  restartCount: number;
  startedAt: number;
  startTime?: ProcessStartTime | undefined;
}

/** A start time read off the wall clock in milliseconds, the way PM2 reports `pm_uptime`. */
export function unixEpochStartTime(value: number): ProcessStartTime {
  return { status: 'known', value, domain: 'unix-epoch', unit: 'milliseconds' };
}

export function sameProcessStartTime(
  left: ProcessInstanceTiming,
  right: ProcessInstanceTiming,
): boolean {
  const leftTime = readCompatibleProcessStartTime(left);
  const rightTime = readCompatibleProcessStartTime(right);
  if (leftTime.status !== 'known' || rightTime.status !== 'known') return false;
  const leftValue = leftTime.startTime;
  const rightValue = rightTime.startTime;
  if (leftValue.status !== 'known' || rightValue.status !== 'known') return false;
  if (
    leftValue.value !== rightValue.value ||
    leftValue.domain !== rightValue.domain ||
    leftValue.unit !== rightValue.unit
  ) {
    return false;
  }
  return leftValue.domain === 'monotonic' && rightValue.domain === 'monotonic'
    ? leftValue.bootId === rightValue.bootId
    : true;
}

/** A binding names an immutable release directly under the releases root, by its own SHA. */
export function assertBindingRoot(
  releasesRoot: string,
  subject: { readonly kind: 'Process' | 'Reusable output'; readonly name: string },
  binding: Pick<ReleaseProcessBinding, 'sha' | 'releaseRoot'>,
): void {
  if (
    path.dirname(binding.releaseRoot) !== releasesRoot ||
    path.basename(binding.releaseRoot) !== binding.sha
  ) {
    throw new Error(
      `${subject.kind} binding escapes immutable releases: ${subject.name}`,
    );
  }
}

/** One supervised process instance: same pid, restart count and start time on the same clock. */
export function sameInstance(
  left: ProcessInstanceTiming,
  right: ProcessInstanceTiming,
): boolean {
  return (
    left.pid === right.pid &&
    left.restartCount === right.restartCount &&
    sameProcessStartTime(left, right)
  );
}

export const ReleaseProcessBindingMapSchema = z.record(
  ProcessNameSchema,
  ReleaseProcessBindingSchema,
);

const ActivationSetContentSchema = z.strictObject({
  schema: z.literal('activation-set/v1'),
  logicalReleaseSha: GitShaSchema,
  bindings: ReleaseProcessBindingMapSchema,
});
export const ActivationSetIdentitySchema = ActivationSetContentSchema.extend({
  digest: Sha256HexSchema,
})
  .strict()
  .superRefine((identity, context) => {
    const { digest, ...content } = identity;
    if (canonicalDigest(content) !== digest) {
      context.addIssue({
        code: 'custom',
        path: ['digest'],
        message: 'activation-set digest differs from its canonical binding matrix',
      });
    }
  });
type ActivationSetIdentity = z.infer<typeof ActivationSetIdentitySchema>;

export function createActivationSetIdentity(input: {
  logicalReleaseSha: string;
  bindings: z.infer<typeof ReleaseProcessBindingMapSchema>;
}): ActivationSetIdentity {
  const content = ActivationSetContentSchema.parse({
    schema: 'activation-set/v1',
    logicalReleaseSha: input.logicalReleaseSha,
    bindings: input.bindings,
  });
  return ActivationSetIdentitySchema.parse({
    ...content,
    digest: canonicalDigest(content),
  });
}
export const ReleaseProcessSnapshotMapSchema = z.record(
  ProcessNameSchema,
  ReleaseProcessSnapshotSchema,
);
export const ReleaseProcessActionMapSchema = z.record(
  ProcessNameSchema,
  ReleaseProcessActionSchema,
);
export const ReleaseProcessDecisionMapSchema = z.record(
  ProcessNameSchema,
  ReleaseProcessDecisionSchema,
);
