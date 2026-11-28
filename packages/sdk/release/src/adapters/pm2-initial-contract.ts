import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/index.ts';

const RelativePath = z
  .string()
  .min(1)
  .refine((value) => !path.isAbsolute(value) && !value.split(/[\\/]/).includes('..'));
const StateEnvironmentFileSchema = z.strictObject({
  path: AbsolutePathSchema,
  sha256: Sha256HexSchema,
});
export const Pm2InitialAdoptionSchema = z.strictObject({
  processes: z.record(
    z.string().min(1),
    z.strictObject({
      root: AbsolutePathSchema,
      artifacts: z.array(RelativePath).min(1),
      stateEnvironment: z.array(z.string().min(1)),
      stateEnvironmentFile: StateEnvironmentFileSchema.optional(),
    }),
  ),
});
export type Pm2InitialAdoption = z.infer<typeof Pm2InitialAdoptionSchema>;

const InitialPm2ProcessSchema = z.object({
  name: z.string(),
  pid: z.number().positive(),
  startedAt: z.number(),
  root: AbsolutePathSchema,
  artifacts: z.record(z.string(), z.string()),
  statePaths: z.record(z.string(), AbsolutePathSchema),
  stateEnvironmentFile: StateEnvironmentFileSchema.extend({
    realpath: AbsolutePathSchema,
  }).optional(),
  configuration: z.looseObject({
    name: z.string(),
    script: AbsolutePathSchema,
    cwd: AbsolutePathSchema,
    env: z.record(z.string(), z.string()),
    interpreter: z.string(),
  }),
});
export const InitialPm2CheckpointSchema = z.object({
  schemaVersion: z.literal(1),
  sha: GitShaSchema,
  status: z.enum(['captured', 'restored']),
  processes: z.array(InitialPm2ProcessSchema).min(1),
});
export type InitialPm2Checkpoint = z.infer<typeof InitialPm2CheckpointSchema>;
