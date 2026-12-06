import { z } from 'zod';
import { GitShaSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import {
  DeploymentRepositoryKeySchema,
  ProductionRuntimeTargetSchema,
} from '../../contract/runtime-manifest.ts';
import { NodeIdentityLineagePageSchema } from './identity-lineage-contract.ts';
import { Pm2TemporaryProcessPageSchema } from './pm2-temporary-contract.ts';

export const NodeTargetsReadResultSchema = z.strictObject({
  schema: z.literal('node-targets-read/v1'),
  revision: z.number().int().nonnegative(),
  lineage: NodeIdentityLineagePageSchema.optional(),
  temporaryProcesses: Pm2TemporaryProcessPageSchema.optional(),
  deployments: z.array(
    z.strictObject({
      identity: ReleaseObservationIdentitySchema,
      /**
       * The repository this deployment was released from, so a reader can
       * bind a target to a project without a dictionary of its own.
       * Absent for a deployment registered before the field existed.
       */
      repositoryId: DeploymentRepositoryKeySchema.optional(),
      releaseSha: GitShaSchema.optional(),
      runtimeRoot: z.string().startsWith('/'),
      registeredAt: UtcInstantSchema,
      targets: z.array(ProductionRuntimeTargetSchema),
    }),
  ),
});
export type NodeTargetsReadResult = z.infer<typeof NodeTargetsReadResultSchema>;
