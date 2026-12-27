import { z } from 'zod';
import { AbsolutePathSchema } from '../../../../../src/absolute-path.ts';
import { Sha256HexSchema } from '../../../../../src/wire-primitives.ts';

export const ObservationCutoverHistorySchema = z.strictObject({
  sourceRuntimeRoot: AbsolutePathSchema,
  throughCursor: z
    .string()
    .regex(/^v1-[0-9]{20}$/)
    .nullable(),
});
export type ObservationCutoverHistory = z.infer<typeof ObservationCutoverHistorySchema>;

export const RecoveredCutoverHistorySchema = ObservationCutoverHistorySchema.extend({
  receiptDigest: Sha256HexSchema,
}).strict();
