import { z } from 'zod';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';

/** Recorded reason an in-flight release attempt was closed as abandoned. */
export const AbandonmentSchema = z
  .strictObject({
    reason: z.literal('process-gone'),
    lastTrustworthyAt: UtcInstantSchema,
    observedAt: UtcInstantSchema,
  })
  .nullable();
export type Abandonment = z.infer<typeof AbandonmentSchema>;
