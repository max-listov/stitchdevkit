import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { DeploymentReaderSchema } from './deployment-readers.ts';

/**
 * What only the node a deployment runs on can answer, as `resolveReleaseNodeFacts` reads it there.
 * A root the node has not issued yet is absent: the engine issues it under the node's apps root.
 */
export const ReleaseNodeFactsSchema = z.strictObject({
  repositoryRoot: AbsolutePathSchema,
  environmentFile: AbsolutePathSchema,
  runtimeRoot: AbsolutePathSchema.optional(),
  productReleaseRegistryFile: AbsolutePathSchema,
  /** The account the node's web server runs as, from its profile; absent on a node that names none. */
  webServer: DeploymentReaderSchema.optional(),
});
export type ReleaseNodeFacts = z.infer<typeof ReleaseNodeFactsSchema>;
