import type { z } from 'zod';
import { BuildClassSchema } from './build-resource-class.ts';

/** A command may narrow its class ceilings, never its shared reservation or lease. */
export const BuildResourceLimitsSchema = BuildClassSchema.pick({
  memoryMb: true,
  cpuPercent: true,
  tasksMax: true,
})
  .partial()
  .refine((limits) => Object.values(limits).some((value) => value !== undefined), {
    error: 'build-resource-limits-empty',
  });

export type BuildResourceLimits = z.infer<typeof BuildResourceLimitsSchema>;
