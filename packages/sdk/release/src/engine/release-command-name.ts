import { z } from 'zod';

/** The release runs a node starts, by the word the engine is given. */
export const ReleaseCommandSchema = z.enum([
  'auto',
  'prewarm',
  'deploy',
  'bootstrap',
  'rehearse',
  'rollback',
  'verify',
]);
