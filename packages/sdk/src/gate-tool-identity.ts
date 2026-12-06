import { z } from 'zod';

/**
 * What a gate result is allowed to depend on besides the source it read.
 *
 * A gate re-run on a different runtime is a different experiment, so the
 * identity is part of the attestation and a mismatch forbids reuse.
 */
export const GateToolIdentitySchema = z.object({
  runtime: z.string().min(1),
  version: z.string().min(1),
  runtimeProbe: z
    .object({ command: z.string().min(1), output: z.string() })
    .nullable()
    .default(null),
});
export type GateToolIdentity = z.infer<typeof GateToolIdentitySchema>;
