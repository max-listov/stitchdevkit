import { z } from 'zod';

/** Operator-side orchestration stage recorded on release lifecycle and terminal results. */
export const ReleaseOrchestrationStageSchema = z.enum([
  'repository',
  'plan',
  'prewarm',
  'source-gates',
  'publish',
  'artifact',
  'transport',
  'evidence-read',
]);
export type ReleaseOrchestrationStage = z.infer<typeof ReleaseOrchestrationStageSchema>;
