import { z } from 'zod';
import { BuildResourceLimitsSchema } from '../build/build-resource-limits.ts';
import { BuildResourceClassSchema } from '../build/build-resource-policy.ts';
import { RelativePathSchema } from './paths.ts';

export const ReleaseCommandSchema = z.object({
  executable: z.string().min(1),
  args: z.array(z.string()),
  cwd: RelativePathSchema.optional(),
  buildResourceClass: BuildResourceClassSchema.optional(),
  buildResourceLimits: BuildResourceLimitsSchema.optional(),
});
export type ReleaseCommand = z.infer<typeof ReleaseCommandSchema>;
