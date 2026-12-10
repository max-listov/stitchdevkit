import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';

/**
 * Node-resolved Bun launcher from `<nodeStateRoot>/runtimes/bun-<version>-<sha12>/bun`.
 * Written by release admission or retained verification, never declared by a repository.
 */
export const NodeRuntimeLauncherSchema = z.strictObject({
  executable: AbsolutePathSchema,
  sha256: Sha256HexSchema.optional(),
  version: z.string().min(1).optional(),
});
export type NodeRuntimeLauncher = z.infer<typeof NodeRuntimeLauncherSchema>;
