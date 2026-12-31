import { z } from 'zod';

/** A document whose header no YAML parser reads. */
export const DocumentHeaderFindingSchema = z.strictObject({
  file: z.string().min(1),
  line: z.number().int().positive(),
  message: z.string().min(1),
});
export type DocumentHeaderFinding = z.infer<typeof DocumentHeaderFindingSchema>;
