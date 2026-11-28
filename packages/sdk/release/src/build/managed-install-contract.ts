import { z } from 'zod';

/** Each boundary is a frozen workspace root wholly contained by the disposable tree. */
export const ManagedInstallSchema = z.strictObject({
  boundaries: z.array(z.string().startsWith('/').min(2)).min(1).max(32),
});
export type ManagedInstall = z.infer<typeof ManagedInstallSchema>;
