import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { DeploymentRepositoryKeySchema } from '../../contract/runtime-manifest.ts';
import {
  isCompletedDeploymentRetirement,
  readDeploymentRetirement,
} from '../../deployment/retirement.ts';
import { deploymentRootRegistryFile } from '../../deployment/root-registry-file.ts';
import {
  type DeploymentRootRegistry,
  readDeploymentRootRegistry,
} from '../../deployment/roots.ts';
import { readHostAppsCatalog, withHostAppsCatalogLock } from '../../host-apps/catalog.ts';
import {
  BoundedStatFingerprintCache,
  regularFileFingerprint,
} from '../../host-apps/stat-fingerprint-cache.ts';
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
import { readObservationOrUnavailable } from './targets-observation.ts';

type TargetDeployment = NodeTargetsReadResult['deployments'][number];

interface ObservationDeploymentHint {
  firstOccurredAt?: string;
  repositoryId?: string;
}

const observationHintsCache = new WeakMap<
  IndexState['records'],
  Map<string, ObservationDeploymentHint>
>();
const deploymentRootRegistryCache =
  new BoundedStatFingerprintCache<DeploymentRootRegistry>(64);

async function readCachedDeploymentRootRegistry(
  ownerStateRoot: string,
): Promise<DeploymentRootRegistry> {
  const file = deploymentRootRegistryFile(ownerStateRoot);
  const fingerprint = await regularFileFingerprint(file);
  const cached = deploymentRootRegistryCache.get(file, fingerprint);
  if (cached.hit) return cached.value;
  const parsed = await readDeploymentRootRegistry(ownerStateRoot);
  const afterFingerprint = await regularFileFingerprint(file);
  if (fingerprint !== null && afterFingerprint === fingerprint) {
    deploymentRootRegistryCache.set(file, fingerprint, parsed);
  }
  return parsed;
}

/**
 * Extracts per-identity observation hints (earliest event timestamp and latest declared
 * `repositoryId`) from the node's aggregate observation index.
 */
function observationDeploymentHints(
  records: IndexState['records'],
): Map<string, ObservationDeploymentHint> {
  const cached = observationHintsCache.get(records);
  if (cached !== undefined) return cached;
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
  observationHintsCache.set(records, hints);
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
  observationState: Pick<IndexState, 'records' | 'checkpoints'>;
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
 *
 * An observation index that cannot be read does not take the desired state down with it: the
 * catalog and the declared roots are answered, and `observation: { status: 'unavailable', reason,
 * detail }` says that what only the index knows (deployments it accepted before their first
 * activation, and the repository it names for a declared root) is missing from the answer, not
 * absent from the node. Only a failure to read, parse or validate the index is answered so; any
 * other failure is thrown. A lineage asked for beside it, which is read from the index, reads as
 * `evidence-unavailable`.
 */
export async function readNodeTargets(
  catalogFile: string,
  input: NodeTargetsReadInput = {},
  options: {
    /** The observation index, from a reader that caches it (the resident exporter's); else read whole. */
    readObservationState?: () => Promise<{ state: IndexState }>;
  } = {},
): Promise<NodeTargetsReadResult> {
  const request = NodeTargetsReadInputSchema.parse(input);
  const resolvedCatalogFile = path.resolve(catalogFile);
  const ownerStateRoot = path.dirname(resolvedCatalogFile);
  const observationStateRoot = path.join(
    path.dirname(ownerStateRoot),
    'node-release-observation',
  );
  const readObservationState =
    options.readObservationState ?? (() => readState(observationStateRoot));
  const read = async () => {
    const [catalog, roots, read] = await Promise.all([
      readHostAppsCatalog(resolvedCatalogFile),
      readCachedDeploymentRootRegistry(ownerStateRoot),
      readObservationOrUnavailable(readObservationState),
    ]);
    const observation = 'state' in read ? read : null;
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
      observationState: observation?.state ?? { records: [], checkpoints: {} },
    });
    return NodeTargetsReadResultSchema.parse({
      schema: 'node-targets-read/v1',
      revision: catalog.revision,
      ...('state' in read ? {} : { observation: read }),
      ...(request.lineage
        ? {
            lineage: await readNodeIdentityLineage({
              catalog,
              ownerStateRoot,
              request: request.lineage,
              ...(observation === null ? {} : { observationState: observation.state }),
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
  return request.lineage ? withHostAppsCatalogLock(resolvedCatalogFile, read) : read();
}
