import { z } from 'zod';

/** Supervisor-issued instance identity, independent of elapsed uptime and live metrics. */
export const HostAppProcessInstanceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('systemd'),
    invocationId: z.string().regex(/^[0-9a-f]{32}$/),
    pid: z.number().int().nonnegative().nullable(),
  }),
]);
export type HostAppProcessInstance = z.infer<typeof HostAppProcessInstanceSchema>;
