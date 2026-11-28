import { ProcessInstanceSchema } from 'stitchkit/process';
import { z } from 'zod';

export const ProjectRunProcessIdentitySchema = z.strictObject({
  pid: z.number().int().positive(),
  processGroupId: z.number().int().positive(),
  birth: z.string().regex(/^\d+$/),
  instance: ProcessInstanceSchema.optional(),
});
