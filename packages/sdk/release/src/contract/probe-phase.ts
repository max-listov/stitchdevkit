import { z } from 'zod';

export const ReleaseProbePhaseSchema = z.enum([
  'pre-activation',
  'post-activation',
  'public',
]);
export type ReleaseProbePhase = z.infer<typeof ReleaseProbePhaseSchema>;
