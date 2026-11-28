import { z } from 'zod';
import { ReleaseVerificationSchema } from './evidence-schema.ts';

/** The retained runner proves activation. Today's probes decide the operator's verdict. */
export const RollbackEvidenceSchema = z.strictObject({
  retainedAttemptId: z.uuid(),
  verification: z.discriminatedUnion('status', [
    z.strictObject({ status: z.enum(['pending', 'not-run', 'failed']) }),
    z.strictObject({
      status: z.literal('verified'),
      report: ReleaseVerificationSchema,
    }),
  ]),
});
