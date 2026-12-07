import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { DeploymentRepositoryKeySchema } from '../../contract/runtime-manifest.ts';
import {
  isCompletedDeploymentRetirement,
  readDeploymentRetirement,
} from '../../deployment/retirement.ts';
import {
  type DeploymentRootRegistry,
  readDeploymentRootRegistry,
} from '../../deployment/roots.ts';
import { readHostAppsCatalog, withHostAppsCatalogLock } from '../../host-apps/catalog.ts';
import { readPm2TemporaryProcessPage } from '../../process/pm2-temporary-history.ts';
import { identityKey, indexFile } from '../observation/release-identity.ts';
import { readState } from '../observation/release-state.ts';
import type { IndexState } from '../observation/release-state-schema.ts';
import {
  type NodeTargetsReadInput,
  NodeTargetsReadInputSchema,
} from './identity-lineage-contract.ts';
import { readNodeIdentityLineage } from './identity-lineage-read.ts';
import {
  type NodeTargetsReadResult,
  NodeTargetsReadResultSchema,
} from './targets-contract.ts';

type TargetDeployment = NodeTargetsReadResult['deployments'][number];

interface ObservationDeploymentHint {
  firstOccurredAt?: string;
  repositoryId?: string;
}

/**
 * Extracts per-identity observation hints (earliest event timestamp and latest declared
 * `repositoryId`) from the node's aggregate observation index.
 */
function observationDeploymentHints(
  records: IndexState['records'],
): Map<string, ObservationDeploymentHint> {
  const hints = new Map<string, ObservationDeploymentHint>();
  for (const record of records) {
    if (record.kind !== 'event') continue;
    const key = identityKey(record.event.identity);
    const existing = hints.get(key) ?? {};
    const sourceEvent = record.event.event;
    if (existing.firstOccurredAt === undefined) {
      existing.firstOccurredAt = sourceEvent.occurredAt;
    }
    if (
      sourceEvent.eventType === 'release.lifecycle/v1' ||
      sourceEvent.eventType === 'release.verified/v4'
    ) {
      const { releaseContent } = sourceEvent.payload;
      if (releaseContent.status === 'declared') {
        const parsed = DeploymentRepositoryKeySchema.safeParse(
          releaseContent.repositoryId,
        );
        if (parsed.success) existing.repositoryId = parsed.data;
      }
    }
    hints.set(key, existing);
  }
  return hints;
}

async function fallbackCheckpointRegisteredAt(
  observationStateRoot: string,
): Promise<string> {
  const metadata = await lstat(indexFile(observationStateRoot));
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error('Node release observation index is not a regular file');
  }
  return metadata.mtime.toISOString();
}

/**
 * Includes deployments that this node owns or actively observes before their first activation:
 *
 * 1. Declared or issued entries in `deployment-roots.json` (excluding cleanly retired deployments
 *    that do not have a newly accepted observation checkpoint).
 * 2. Accepted observation checkpoints (`checkpoint.accepted === true`) so the owner's deployment
 *    surface never omits an identity whose lifecycle events the node's journal already publishes.
 */
async function collectPreActivationDeployments(input: {
  ownerStateRoot: string;
  observationStateRoot: string;
  seenKeys: Set<string>;
  roots: DeploymentRootRegistry;
  observationState: IndexState;
}): Promise<TargetDeployment[]> {
  const { ownerStateRoot, observationStateRoot, seenKeys, roots, observationState } =
    input;
  const hints = observationDeploymentHints(observationState.records);
  const preActivation: TargetDeployment[] = [];

  for (const entry of roots.deployments) {
    const key = identityKey(entry.identity);
    if (seenKeys.has(key)) continue;
    const checkpoint = observationState.checkpoints[key];
    if (checkpoint?.accepted !== true) {
      const retirement = await readDeploymentRetirement(ownerStateRoot, entry.identity);
      if (
        isCompletedDeploymentRetirement(retirement, entry.identity) &&
        Date.parse(entry.assignedAt) <= Date.parse(retirement.completedAt)
      ) {
        continue;
      }
    }
    const repositoryId = hints.get(key)?.repositoryId;
    preActivation.push({
      identity: entry.identity,
      ...(repositoryId === undefined ? {} : { repositoryId }),
      runtimeRoot: entry.runtimeRoot,
      registeredAt: entry.assignedAt,
      targets: [],
    });
    seenKeys.add(key);
  }

  let fallbackRegisteredAt: string | undefined;
  for (const checkpoint of Object.values(observationState.checkpoints)) {
    if (!checkpoint.accepted) continue;
    const key = identityKey(checkpoint.identity);
    if (seenKeys.has(key)) continue;
    const hint = hints.get(key);
    let registeredAt = hint?.firstOccurredAt;
    if (registeredAt === undefined) {
      if (fallbackRegisteredAt === undefined) {
        fallbackRegisteredAt = await fallbackCheckpointRegisteredAt(observationStateRoot);
      }
      registeredAt = fallbackRegisteredAt;
    }
    preActivation.push({
      identity: checkpoint.identity,
      ...(hint?.repositoryId === undefined ? {} : { repositoryId: hint.repositoryId }),
      runtimeRoot: checkpoint.runtimeRoot,
      registeredAt,
      targets: [],
    });
    seenKeys.add(key);
  }

  return preActivation;
}

/**
 * What this node is supposed to be running, plus deployments the node already owns or observes
 * before their first activation.
 *
 * Catalog rows carry the desired targets of activated releases. Deployments declared in
 * `deployment-roots.json` or accepted into node release observation before reaching `activate`
 * appear with `targets: []` so downstream consumers never reject lifecycle events of a first
 * deployment (including failures on `prepare`, `preflight`, `candidate` or `migrate`).
 */
export async function readNodeTargets(
  catalogFile: string,
  input: NodeTargetsReadInput = {},
): Promise<NodeTargetsReadResult> {
  const request = NodeTargetsReadInputSchema.parse(input);
  const resolvedCatalogFile = path.resolve(catalogFile);
  const ownerStateRoot = path.dirname(resolvedCatalogFile);
  const observationStateRoot = path.join(
    path.dirname(ownerStateRoot),
    'node-release-observation',
  );
  const read = async () => {
    const [catalog, roots, observation] = await Promise.all([
      readHostAppsCatalog(resolvedCatalogFile),
      readDeploymentRootRegistry(ownerStateRoot),
      readState(observationStateRoot),
    ]);
    const catalogDeployments: TargetDeployment[] = catalog.deployments.map(
      (deployment) => ({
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
      }),
    );
    const seenKeys = new Set(
      catalog.deployments.map((deployment) => identityKey(deployment.identity)),
    );
    const preActivationDeployments = await collectPreActivationDeployments({
      ownerStateRoot,
      observationStateRoot,
      seenKeys,
      roots,
      observationState: observation.state,
    });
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
              ownerStateRoot,
              request: request.lineage,
              observationState: observation.state,
            }),
          }
        : {}),
      deployments: [...catalogDeployments, ...preActivationDeployments].sort(
        (left, right) =>
          `${left.identity.projectId}/${left.identity.deploymentId}/${left.identity.environment}`.localeCompare(
            `${right.identity.projectId}/${right.identity.deploymentId}/${right.identity.environment}`,
          ),
      ),
    });
  };
  return request.lineage || request.temporaryProcesses
    ? withHostAppsCatalogLock(resolvedCatalogFile, read)
    : read();
}
