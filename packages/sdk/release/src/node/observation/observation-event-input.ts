import { z } from 'zod';
import { GitShaSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { ReleaseRunIdentitySchema } from '../../contract/observation.ts';
import { ReleaseInvocationIdSchema } from '../../engine/schema-core.ts';
import { ObservationJournalCursorSchema } from './journal-cursor.ts';

export const ObservationEventInputSchema = z.object({
  eventId: z.string().min(1).max(200),
  eventType: z.string().regex(/^[a-z][a-z0-9.-]*\/v[1-9][0-9]*$/),
  occurredAt: UtcInstantSchema,
  observation: ReleaseRunIdentitySchema,
  invocationId: ReleaseInvocationIdSchema,
  attemptId: z.uuid().nullable(),
  sha: GitShaSchema,
  payload: z.record(z.string(), z.unknown()),
});
export type ObservationEventInput = z.infer<typeof ObservationEventInputSchema>;

export const ObservationJournalRecordSchema = ObservationEventInputSchema.extend({
  schemaVersion: z.literal(1),
  cursor: ObservationJournalCursorSchema,
});
export type ObservationJournalRecord = z.infer<typeof ObservationJournalRecordSchema>;
