import { z } from 'zod';

export const NodeReleaseLifecycleBindingEvidenceSchema = z
  .strictObject({
    status: z.enum([
      'not-declared',
      'not-configured',
      'available',
      'unavailable',
      'topic-refused',
    ]),
    adapter: z.literal('stitchwire-events/v1').nullable(),
    refusal: z.string().min(1).max(512).optional(),
  })
  .default({ status: 'not-configured', adapter: null });
