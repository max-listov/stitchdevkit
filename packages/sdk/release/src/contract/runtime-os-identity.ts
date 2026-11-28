import { z } from 'zod';

/** Node-assigned IDs, independent of the PM2 daemon's own account. Root is never admissible. */
export const RuntimeOsIdentitySchema = z.strictObject({
  uid: z.number().int().positive().max(4_294_967_294),
  gid: z.number().int().positive().max(4_294_967_294),
});
export type RuntimeOsIdentity = z.infer<typeof RuntimeOsIdentitySchema>;
