import { z } from 'zod';

/** How DevKit manages a row on this node, independent of its deployment environment. */
export const HostAppManagementSchema = z.enum(['release', 'declared', 'ad-hoc']);
export type HostAppManagement = z.infer<typeof HostAppManagementSchema>;
