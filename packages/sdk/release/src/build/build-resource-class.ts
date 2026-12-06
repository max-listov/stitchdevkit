import { z } from 'zod';

/** Named build resource class declared by a node's build-resource policy. */
export const BuildResourceClassSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

export const BuildClassSchema = z.strictObject({
  memoryMb: z.number().int().min(32),
  /**
   * Which CPUs the build may run on, when limiting how much work it does at
   * once is the point rather than how fast it goes.
   */
  allowedCpus: z
    .string()
    .regex(/^\d+(-\d+)?(,\d+(-\d+)?)*$/)
    .optional(),
  cpuPercent: z.number().positive(),
  tasksMax: z.number().int().min(8),
  slots: z.number().int().min(1).max(16),
});
