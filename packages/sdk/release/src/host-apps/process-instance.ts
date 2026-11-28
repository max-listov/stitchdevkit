import { z } from 'zod';
import { Pm2ManagerScopeSchema } from './pm2/scope.ts';

/** Supervisor-issued instance identity, independent of elapsed uptime and live metrics. */
export const HostAppProcessInstanceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('pm2'),
    scope: Pm2ManagerScopeSchema.optional(),
    managerId: z.number().int().nonnegative(),
    pid: z.number().int().nonnegative().nullable(),
    startedAt: z.number().int().nonnegative(),
    restarts: z.number().int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal('systemd'),
    invocationId: z.string().regex(/^[0-9a-f]{32}$/),
    pid: z.number().int().nonnegative().nullable(),
  }),
]);
export type HostAppProcessInstance = z.infer<typeof HostAppProcessInstanceSchema>;
