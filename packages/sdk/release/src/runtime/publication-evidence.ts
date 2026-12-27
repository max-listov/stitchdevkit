import { z } from 'zod';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';

/** The node registry publication boundary, independent of activation and a Git mirror. */
export const RuntimePublicationEvidenceSchema = z
  .strictObject({
    status: z.enum([
      'not-attempted',
      'attempted',
      'published',
      'not-configured',
      'refused',
      'unknown',
    ]),
    targetSha: GitShaSchema,
    observedSha: GitShaSchema.nullable(),
    observedAt: UtcInstantSchema.nullable(),
  })
  .superRefine((evidence, context) => {
    if (
      evidence.status === 'published' &&
      (evidence.observedSha !== evidence.targetSha || !evidence.observedAt)
    )
      context.addIssue({
        code: 'custom',
        message: 'Published runtime requires an exact observed target',
      });
  });
export type RuntimePublicationEvidence = z.infer<typeof RuntimePublicationEvidenceSchema>;
