import path from 'node:path';
import { readHostAppsCatalog, withHostAppsCatalogLock } from '../../host-apps/catalog.ts';
import { readPm2TemporaryProcessPage } from '../../process/pm2-temporary-history.ts';
import {
  type NodeTargetsReadInput,
  NodeTargetsReadInputSchema,
} from './identity-lineage-contract.ts';
import { readNodeIdentityLineage } from './identity-lineage-read.ts';
import {
  type NodeTargetsReadResult,
  NodeTargetsReadResultSchema,
} from './targets-contract.ts';

/**
 * What this node is supposed to be running.
 *
 * The catalog has always known it — criticality, lifecycle, probes and resource
 * budget per target — and nothing could read it. The application snapshot
 * returns the observed half only, so a consumer asking "is everything that
 * should be running actually running" had to supply the desired half itself,
 * and one did: a hand-maintained list of a machine's targets, kept in a
 * repository that does not own that machine. The cost of the hand-written half
 * is already proven — when a supervisor's state was restored incomplete, "what
 * should be running" had no authoritative answer anywhere.
 *
 * Desired state, and only desired state. Nothing here observes a process; the
 * comparison is the reader's, and it can now be made against owner data.
 */
export async function readNodeTargets(
  catalogFile: string,
  input: NodeTargetsReadInput = {},
): Promise<NodeTargetsReadResult> {
  const request = NodeTargetsReadInputSchema.parse(input);
  const read = async () => {
    const catalog = await readHostAppsCatalog(catalogFile);
    return NodeTargetsReadResultSchema.parse({
      schema: 'node-targets-read/v1',
      revision: catalog.revision,
      ...(request.temporaryProcesses
        ? {
            temporaryProcesses: await readPm2TemporaryProcessPage({
              catalog,
              request: request.temporaryProcesses,
            }),
          }
        : {}),
      ...(request.lineage
        ? {
            lineage: await readNodeIdentityLineage({
              catalog,
              ownerStateRoot: path.dirname(catalogFile),
              request: request.lineage,
            }),
          }
        : {}),
      deployments: catalog.deployments
        .map((deployment) => ({
          identity: deployment.identity,
          ...(deployment.releaseSha === undefined
            ? {}
            : { releaseSha: deployment.releaseSha }),
          ...(deployment.repositoryId === undefined
            ? {}
            : { repositoryId: deployment.repositoryId }),
          runtimeRoot: deployment.runtimeRoot,
          registeredAt: deployment.registeredAt,
          targets: deployment.targets,
        }))
        .sort((left, right) =>
          `${left.identity.projectId}/${left.identity.deploymentId}`.localeCompare(
            `${right.identity.projectId}/${right.identity.deploymentId}`,
          ),
        ),
    });
  };
  return request.lineage || request.temporaryProcesses
    ? withHostAppsCatalogLock(catalogFile, read)
    : read();
}
