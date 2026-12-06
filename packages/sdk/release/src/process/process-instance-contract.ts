import { z } from 'zod';

/**
 * Pure browser-safe shape matching `stitchkit/process`'s `ProcessInstanceSchema`.
 *
 * Parity against `ProcessInstanceSchema` is pinned by unit test so browser-safe
 * release contracts never import `stitchkit/process` (which reads `process.argv`
 * at module evaluation time).
 */
export const ObservedProcessInstanceSchema = z.strictObject({
  platform: z.enum(['linux', 'darwin']),
  bootId: z.string().min(1),
  namespace: z.string().min(1),
  startId: z.string().regex(/^\d+$/),
});
