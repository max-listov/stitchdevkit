import { z } from 'zod';
import { AbsolutePathSchema } from '../../../../src/absolute-path.ts';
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
  detail: z.string().min(1),
});
export type NodeUpdateScheduler = z.infer<typeof NodeUpdateSchedulerSchema>;
