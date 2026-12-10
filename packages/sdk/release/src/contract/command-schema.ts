import { z } from 'zod';
import { BuildResourceClassSchema } from '../build/build-resource-class.ts';
import { BuildResourceLimitsSchema } from '../build/build-resource-limits.ts';
import { RelativePathSchema } from './paths.ts';

export const ReleaseCommandSchema = z.strictObject({
  executable: z.string().min(1),
  args: z.array(z.string()),
  cwd: RelativePathSchema.optional(),
  buildResourceClass: BuildResourceClassSchema.optional(),
  buildResourceLimits: BuildResourceLimitsSchema.optional(),
});
export type ReleaseCommand = z.infer<typeof ReleaseCommandSchema>;
