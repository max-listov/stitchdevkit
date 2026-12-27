import { z } from 'zod';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';

/**
 * What the journal says about one arriving request, including the ones the door refuses.
 *
 * It used to say nothing about those, and the silence cost a consumer an hour. Shipping a revision made
 * the door refuse every call carrying the previous one, and because the refusal returned before the audit
 * was written, the node's own journal showed a clean history while a live caller was refused every few
 * minutes — the same defect as a check that answers `ok` to a question it never asked.
 *
 * So a refused envelope is recorded too, and the fields it cannot know are `null` rather than invented: an
 * envelope the door refused has no request id, no caller and no operation, and writing a placeholder there
 * would put a fact in the journal that nobody measured. `refusal` names why, so the two cases a reader
 * must not confuse — refused at the door, answered by the owner — are one field apart.
 */
export const NodeObservationAuditRecordSchema = z.strictObject({
  schema: z.literal('node-observation-audit/v1'),
  requestId: z.uuid().nullable(),
  caller: z.string().min(1).max(256).nullable(),
  operation: z.string().min(1).max(128).nullable(),
  httpStatus: z.number().int().min(100).max(599),
  durationMs: z.number().int().nonnegative(),
  recordedAt: UtcInstantSchema,
  /** `null` when the owner answered; a named cause when the door refused. */
  refusal: z.enum(['oversized', 'malformed-envelope']).nullable().default(null),
});
export type NodeObservationAuditRecord = z.infer<typeof NodeObservationAuditRecordSchema>;
