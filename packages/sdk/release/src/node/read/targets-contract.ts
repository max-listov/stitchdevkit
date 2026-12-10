import { z } from 'zod';
import { GitShaSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import {
  DeploymentRepositoryKeySchema,
  ProductionRuntimeTargetSchema,
} from '../../contract/runtime-manifest.ts';
import { NodeIdentityLineagePageSchema } from './identity-lineage-contract.ts';

/*
 * What `node-targets-read` says when the node's release observation index could not be read.
 * The shape is the `unavailable` section of the node contract: a closed `status`, an open
 * `reason` code a reader can act on, and a `detail` for a person. The writer below is strict; the
 * tolerant reader (`read-only-contract.ts`) takes `reason` as an open string and keeps fields it
 * does not know, so a new reason or field does not need a new schema version.
 */

const NodeTargetsObservationUnavailableReasonSchema = z.enum([
  'observation-index-unreadable',
  'observation-index-forbidden',
  'observation-index-invalid',
]);

const NodeTargetsObservationSchema = z.strictObject({
  status: z.literal('unavailable'),
  reason: NodeTargetsObservationUnavailableReasonSchema,
  detail: z.string().min(1),
});
export type NodeTargetsObservation = z.infer<typeof NodeTargetsObservationSchema>;

export const NodeTargetsReadResultSchema = z.strictObject({
  schema: z.literal('node-targets-read/v1'),
  revision: z.number().int().nonnegative(),
  /**
   * Present only when the node's release observation index could not be read: the deployments
   * known from it alone are missing from `deployments`, not absent from the node.
   */
  observation: NodeTargetsObservationSchema.optional(),
  lineage: NodeIdentityLineagePageSchema.optional(),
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
