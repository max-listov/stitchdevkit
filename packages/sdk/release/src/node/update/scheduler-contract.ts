import { z } from 'zod';
import { AbsolutePathSchema } from '../../../../src/absolute-path.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { NODE_UPDATE_INTERVAL_SECONDS } from './scheduler-policy.ts';

export const NodeUpdateSchedulerSchema = z.strictObject({
  manager: z.enum(['launchd', 'systemd']),
  unit: AbsolutePathSchema,
  status: z.enum([
    'scheduled',
    'projected',
    'missing',
    'inactive',
    'unavailable',
    'conflict',
    'unlaunchable',
  ]),
  intervalSeconds: z.literal(NODE_UPDATE_INTERVAL_SECONDS),
  /** Next scheduled attempt as an ISO UTC instant when the timer is active and known. */
  nextRunAt: UtcInstantSchema.nullable().optional(),
  detail: z.string().min(1),
});
export type NodeUpdateScheduler = z.infer<typeof NodeUpdateSchedulerSchema>;
