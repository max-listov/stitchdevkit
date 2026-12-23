import { ProcessInstanceSchema } from 'stitchkit/primitives';
import { z } from 'zod';

/**
 * The process that conducts a publication, named so that a later reader can tell a run that is
 * still going from one whose publisher died: a PID alone is reused, its birth identity is not.
 */
export const PublicationPublisherSchema = z.object({
  pid: z
    .int()
    .min(1)
    .max(2 ** 31 - 1),
  process: ProcessInstanceSchema,
});
export type PublicationPublisher = z.infer<typeof PublicationPublisherSchema>;
