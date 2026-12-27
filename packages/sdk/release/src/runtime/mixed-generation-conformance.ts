import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { ReleaseAvailabilityEvidenceSchema } from '../../../src/release-availability.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ActivationSetIdentitySchema } from '../process/process-binding.ts';

const MeasuredAvailabilitySchema = ReleaseAvailabilityEvidenceSchema.refine(
  (evidence) => evidence.status === 'measured',
  { error: 'conformance transitions require measured availability' },
);

const MixedGenerationConformanceStepSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.enum(['full', 'selective-b', 'selective-c', 'rollback', 'reactivation']),
    status: z.literal('passed'),
    activationSet: ActivationSetIdentitySchema,
    availability: MeasuredAvailabilitySchema,
  }),
  z.strictObject({
    kind: z.literal('maintenance'),
    status: z.literal('passed'),
    evidenceReference: z.string().regex(/^nmr1_[A-Za-z0-9_-]{43}$/),
    inventoryDurationMs: z.number().int().nonnegative(),
  }),
]);
const MixedGenerationLifecycleContentSchema = z
  .strictObject({
    schema: z.literal('mixed-generation-lifecycle-evidence/v1'),
    startedAt: UtcInstantSchema,
    finishedAt: UtcInstantSchema,
    steps: z.array(MixedGenerationConformanceStepSchema).length(6),
  })
  .superRefine((receipt, context) => {
    const expected = [
      'full',
      'selective-b',
      'selective-c',
      'maintenance',
      'rollback',
      'reactivation',
    ];
    for (const [index, step] of receipt.steps.entries()) {
      if (step.kind !== expected[index]) {
        context.addIssue({
          code: 'custom',
          path: ['steps', index, 'kind'],
          message: `conformance step ${index + 1} must be ${expected[index]}`,
        });
      }
    }
  });

export const MixedGenerationLifecycleEvidenceSchema =
  MixedGenerationLifecycleContentSchema.extend({
    digest: Sha256HexSchema,
  })
    .strict()
    .superRefine((receipt, context) => {
      const { digest, ...content } = receipt;
      if (canonicalDigest(content) !== digest) {
        context.addIssue({
          code: 'custom',
          path: ['digest'],
          message: 'mixed-generation conformance digest differs',
        });
      }
    });
export type MixedGenerationLifecycleEvidence = z.infer<
  typeof MixedGenerationLifecycleEvidenceSchema
>;

const MixedGenerationRestartProofSchema = z.strictObject({
  kind: z.enum(['application-restart', 'resident-reader-restart']),
  status: z.literal('passed'),
  testName: z.string().min(1).max(200),
  sourceSha256: Sha256HexSchema,
  durationMs: z.number().int().nonnegative(),
});
export type MixedGenerationRestartProof = z.infer<
  typeof MixedGenerationRestartProofSchema
>;

const MixedGenerationConformanceContentSchema = z.strictObject({
  schema: z.literal('mixed-generation-conformance/v1'),
  lifecycle: MixedGenerationLifecycleEvidenceSchema,
  restartProofs: z.tuple([
    MixedGenerationRestartProofSchema.refine(
      (proof) => proof.kind === 'application-restart',
      { error: 'first restart proof must cover application restart' },
    ),
    MixedGenerationRestartProofSchema.refine(
      (proof) => proof.kind === 'resident-reader-restart',
      { error: 'second restart proof must cover resident reader restart' },
    ),
  ]),
  finishedAt: UtcInstantSchema,
});

const MixedGenerationConformanceReceiptSchema =
  MixedGenerationConformanceContentSchema.extend({
    digest: Sha256HexSchema,
  })
    .strict()
    .superRefine((receipt, context) => {
      const { digest, ...content } = receipt;
      if (canonicalDigest(content) !== digest) {
        context.addIssue({
          code: 'custom',
          path: ['digest'],
          message: 'mixed-generation conformance digest differs',
        });
      }
    });
type MixedGenerationConformanceReceipt = z.infer<
  typeof MixedGenerationConformanceReceiptSchema
>;

export function createMixedGenerationConformanceReceipt(input: {
  lifecycle: MixedGenerationLifecycleEvidence;
  restartProofs: [MixedGenerationRestartProof, MixedGenerationRestartProof];
  finishedAt: string;
}): MixedGenerationConformanceReceipt {
  const content = MixedGenerationConformanceContentSchema.parse({
    schema: 'mixed-generation-conformance/v1',
    ...input,
  });
  return MixedGenerationConformanceReceiptSchema.parse({
    ...content,
    digest: canonicalDigest(content),
  });
}
