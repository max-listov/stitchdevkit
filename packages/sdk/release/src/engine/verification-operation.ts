import { z } from 'zod';

/** Native verification and operator results preserve the same measured operations. */
export const ReleaseVerificationOperationSchema = z.object({
  id: z.enum([
    'database',
    'output-integrity',
    'process-stability',
    'probes',
    'public-probes',
    'logs',
  ]),
  durationMs: z.number().int().nonnegative(),
});
export type ReleaseVerificationOperation = z.infer<
  typeof ReleaseVerificationOperationSchema
>;
