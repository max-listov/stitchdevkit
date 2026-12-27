import { z } from 'zod';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import { readDeploymentDatabases } from '../../deployment/database-registry.ts';

/**
 * Which databases this node issued, and to whom.
 *
 * The node issues databases to deployments and models their lifecycle
 * explicitly, including the window between a decision and its outcome and the
 * debt a failed release leaves behind. That registry is the only place where
 * "this database belongs to that deployment" is true, and nothing could read
 * it: a fleet panel could see databases existing on a machine and had no way to
 * tell an orphan from a legitimately issued one, or to show a debt nobody
 * collected — which are precisely the states the registry exists to name.
 *
 * Credentials do not cross this boundary. The registry keeps the values it
 * issued so that asking twice is asking once; this surface reports the declared
 * *names* and the state, never a value. A read command that can leak a password
 * is not a read command anybody can allow.
 */
const NodeDatabaseRowSchema = z.strictObject({
  identity: ReleaseObservationIdentitySchema,
  /** Declared environment names this binding fills — names only, never values. */
  environmentNames: z.array(z.string()),
  state: z.enum(['provisioning', 'issued', 'releasing', 'release-failed']),
  /** Whether an unfinished intent is still held by a live worker. */
  held: z.boolean(),
  issuedAt: UtcInstantSchema,
  updatedAt: UtcInstantSchema,
  detail: z.string().optional(),
});

export const NodeDatabasesReadResultSchema = z.strictObject({
  schema: z.literal('node-databases-read/v1'),
  revision: z.number().int().nonnegative(),
  databases: z.array(NodeDatabaseRowSchema),
});
export type NodeDatabasesReadResult = z.infer<typeof NodeDatabasesReadResultSchema>;

export async function readNodeDatabases(
  stateRoot: string,
): Promise<NodeDatabasesReadResult> {
  const registry = await readDeploymentDatabases(stateRoot);
  return NodeDatabasesReadResultSchema.parse({
    schema: 'node-databases-read/v1',
    revision: registry.revision,
    databases: registry.entries
      .map((entry) => ({
        identity: entry.identity,
        environmentNames: [...entry.environmentNames].sort(),
        state: entry.state,
        held: entry.holder !== null,
        issuedAt: entry.issuedAt,
        updatedAt: entry.updatedAt,
        ...(entry.detail ? { detail: entry.detail } : {}),
      }))
      .sort((left, right) =>
        `${left.identity.projectId}/${left.identity.deploymentId}`.localeCompare(
          `${right.identity.projectId}/${right.identity.deploymentId}`,
        ),
      ),
  });
}
