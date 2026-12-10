import path from 'node:path';
import { z } from 'zod';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../../contract/observation.ts';
import {
  ReleaseControlStatusSchema,
  readReleaseControlStatus,
} from '../../engine/control.ts';
import {
  defaultHostAppsCatalogFile,
  readHostAppsCatalog,
} from '../../host-apps/catalog.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import type { NodeReleaseLiveLogReadResult } from '../../release/live-log-contract.ts';
import type {
  NodeReleaseLiveLogReadInput,
  NodeReleaseLogReadInput,
  NodeReleaseReceiptReadInput,
} from '../read/read-inputs.ts';
import { createCachedNodeReleaseLiveLogReader } from '../release/live-log-read.ts';
import { pruneNodeReleaseSourceArtifacts } from '../release/source-artifacts.ts';
import type {
  NodeReleaseLogReadResult,
  NodeReleaseObservationPage,
  NodeReleaseObservationReconcileResult,
  NodeReleaseReceiptReadResult,
} from './release-contract.ts';
import { identityKey } from './release-identity.ts';
import { createNodeReleaseObservationReaders } from './release-read.ts';
import { createNodeReleaseObservationReconciler } from './release-reconcile.ts';
import {
  MAX_INDEX_BYTES,
  RETAINED_OBSERVATION_INDEX_MAX_BYTES,
  RETAINED_OBSERVATION_RECORDS,
  readState,
  retainObservationRecords,
  withObservationIndexLock,
  writeState,
} from './release-state.ts';
import { createObservationIndexStateCache } from './release-state-cache.ts';
import type { IndexState } from './release-state-schema.ts';

/**
 * Where a node keeps its release-observation lane.
 *
 * Staged the same way the rest of the node surface is: a node under a target
 * root reads and writes its own lane rather than the machine's. The commands
 * that read this lane are invoked by name, so the environment is the only
 * channel they have, and on a node that environment is root-owned — the same
 * trust boundary as the state it points at.
 */
export function nodeReleaseObservationStateRoot(targetRoot?: string): string {
  return hostAppsPlatformPaths({ ...(targetRoot ? { targetRoot } : {}) })
    .observationStateRoot;
}
export type NodeReleaseObservationNotification = {
  schema: 'node-release-observation-change/v1';
  catalogRevision: number;
  appendedRecords: number;
  nextCursor: string;
};

export type NodeReleaseObservationExporter = {
  reconcile: (signal?: AbortSignal) => Promise<NodeReleaseObservationReconcileResult>;
  read: (input?: unknown, signal?: AbortSignal) => Promise<NodeReleaseObservationPage>;
  reconcileAndRead: (
    input?: unknown,
    signal?: AbortSignal,
  ) => Promise<NodeReleaseObservationPage>;
  readControlStatuses: () => Promise<NodeReleaseControlSnapshot[]>;
  readReceipt: (
    input: NodeReleaseReceiptReadInput,
    signal?: AbortSignal,
  ) => Promise<NodeReleaseReceiptReadResult>;
  readLog: (
    input: NodeReleaseLogReadInput,
    signal?: AbortSignal,
  ) => Promise<NodeReleaseLogReadResult>;
  readLiveLog: (
    input: NodeReleaseLiveLogReadInput,
    signal?: AbortSignal,
  ) => Promise<NodeReleaseLiveLogReadResult>;
  compact: (
    retainRecords: number,
  ) => Promise<{ discarded: number; firstAvailableCursor: string | null }>;
  /** The index as this exporter's cache holds it: parsed again only when its stat fingerprint moved. */
  readIndexState: () => Promise<{ state: IndexState; unknownKeys: string[] }>;
};

export const NodeReleaseControlSnapshotSchema = z.strictObject({
  identity: ReleaseObservationIdentitySchema,
  membership: z.enum(['catalog', 'checkpoint']),
  control: ReleaseControlStatusSchema,
});
type NodeReleaseControlSnapshot = z.infer<typeof NodeReleaseControlSnapshotSchema>;

export async function registerNodeReleaseObservationSource(input: {
  identity: ReleaseObservationIdentity;
  runtimeRoot: string;
  stateRoot: string;
  now?: () => Date;
}): Promise<'registered' | 'already-registered' | 'conflict'> {
  const identity = ReleaseObservationIdentitySchema.parse(input.identity);
  const runtimeRoot = path.resolve(input.runtimeRoot);
  const stateRoot = path.resolve(input.stateRoot);
  return await withObservationIndexLock(stateRoot, async () => {
    const { state } = await readState(stateRoot);
    const key = identityKey(identity);
    const existing = state.checkpoints[key];
    if (existing && existing.runtimeRoot !== runtimeRoot) return 'conflict';
    if (existing?.accepted) return 'already-registered';
    state.checkpoints[key] = existing
      ? { ...existing, accepted: true }
      : { identity, runtimeRoot, ownerCursor: null, active: true, accepted: true };
    await writeState(stateRoot, state);
    return 'registered';
  });
}

/** One deployment the node knows about, and why it is in the lane. */
export interface NodeObservationSource {
  identity: ReleaseObservationIdentity;
  runtimeRoot: string;
  /**
   * Which of the two sources holds this deployment's membership right now.
   *
   * The two do not add up, they displace each other: an accepted checkpoint is
   * listed only while the catalog does not name the deployment, and the moment
   * the catalog does, the checkpoint is de-accepted. Both states are healthy,
   * and the transition between them happens with no action by the deployment —
   * which is exactly why it reads from outside like observation being switched
   * off, and why this is worth being able to ask about.
   */
  membership: 'catalog' | 'checkpoint';
  accepted: boolean;
  active: boolean;
  ownerCursor: string | null;
}

/**
 * What this node follows, and by which source, without reading its code.
 *
 * The rule that decides lane membership was previously discoverable only by
 * reading this file: two consumers independently concluded there was a second,
 * magical discovery path, and one of them was about to declare `hostApps` and a
 * runtime manifest that have nothing to do with the lane.
 */
export async function readNodeObservationSources(
  input: { stateRoot?: string; catalogFile?: string } = {},
): Promise<NodeObservationSource[]> {
  const stateRoot = path.resolve(input.stateRoot ?? nodeReleaseObservationStateRoot());
  const catalog = await readHostAppsCatalog(
    input.catalogFile ?? defaultHostAppsCatalogFile(),
  ).catch(() => ({ deployments: [] }));
  const catalogKeys = new Map(
    catalog.deployments.map((deployment) => [
      identityKey(deployment.identity),
      deployment.runtimeRoot,
    ]),
  );
  const { state } = await readState(stateRoot);
  const sources: NodeObservationSource[] = [];
  for (const [key, runtimeRoot] of catalogKeys) {
    const checkpoint = state.checkpoints[key];
    const identity = checkpoint?.identity;
    if (!identity) continue;
    sources.push({
      identity,
      runtimeRoot,
      membership: 'catalog',
      accepted: checkpoint.accepted,
      active: checkpoint.active,
      ownerCursor: checkpoint.ownerCursor,
    });
  }
  for (const [key, checkpoint] of Object.entries(state.checkpoints)) {
    if (catalogKeys.has(key) || !checkpoint.accepted) continue;
    sources.push({
      identity: checkpoint.identity,
      runtimeRoot: checkpoint.runtimeRoot,
      membership: 'checkpoint',
      accepted: true,
      active: checkpoint.active,
      ownerCursor: checkpoint.ownerCursor,
    });
  }
  return sources.sort((left, right) =>
    identityKey(left.identity).localeCompare(identityKey(right.identity)),
  );
}

export function createNodeReleaseObservationExporter(
  input: {
    catalogFile?: string;
    stateRoot?: string;
    notify?: (notification: NodeReleaseObservationNotification) => Promise<void>;
    notificationTimeoutMs?: number;
    nodeId?: string;
    /** The record budget, so a test can reach it without a thousand events. */
    retainedRecords?: number;
    /** The byte budget for retained index records, overriding the 4 MiB default. */
    retainedBytes?: number;
  } = {},
): NodeReleaseObservationExporter {
  const catalogFile = path.resolve(input.catalogFile ?? defaultHostAppsCatalogFile());
  const stateRoot = path.resolve(input.stateRoot ?? nodeReleaseObservationStateRoot());
  const timeoutMs = z
    .number()
    .int()
    .min(10)
    .max(5_000)
    .parse(input.notificationTimeoutMs ?? 1_000);
  const retainedRecords = z
    .number()
    .int()
    .min(1)
    .max(RETAINED_OBSERVATION_RECORDS)
    .parse(input.retainedRecords ?? RETAINED_OBSERVATION_RECORDS);
  const retainedBytes = z
    .number()
    .int()
    .min(1)
    .max(MAX_INDEX_BYTES)
    .parse(input.retainedBytes ?? RETAINED_OBSERVATION_INDEX_MAX_BYTES);
  const stateCache = createObservationIndexStateCache();

  const readControlStatuses = async (): Promise<NodeReleaseControlSnapshot[]> => {
    const sources = await readNodeObservationSources({ stateRoot, catalogFile });
    return Promise.all(
      sources
        .filter((source) => source.accepted)
        .map(async (source) => ({
          identity: source.identity,
          membership: source.membership,
          control: await readReleaseControlStatus(source.runtimeRoot),
        })),
    );
  };

  const { reconcile, reconcileAndRead } = createNodeReleaseObservationReconciler({
    catalogFile,
    stateRoot,
    timeoutMs,
    retainedRecords,
    retainedBytes,
    stateCache,
    notify: input.notify,
  });
  const { read, readReceipt, readLog } = createNodeReleaseObservationReaders(
    stateRoot,
    catalogFile,
    undefined,
    stateCache,
  );
  const readLiveLog = createCachedNodeReleaseLiveLogReader({
    stateRoot,
    nodeId: input.nodeId,
    stateCache,
  });

  const compact = async (retainRecords: number) => {
    const retain = z.number().int().nonnegative().parse(retainRecords);
    return withObservationIndexLock(stateRoot, async () => {
      stateCache.invalidate();
      const { state } = await readState(stateRoot);
      const { discarded, expiredSourceKeys } = retainObservationRecords(
        state,
        retain,
        retainedBytes,
      );
      await writeState(stateRoot, state);
      await pruneNodeReleaseSourceArtifacts(stateRoot, expiredSourceKeys);
      await stateCache.storeAfterPersist({
        stateRoot,
        state,
        unknownKeys: [],
      });
      const first = state.records.at(0);
      return {
        discarded,
        firstAvailableCursor:
          first?.kind === 'event' ? first.event.cursor : (first?.cursor ?? null),
      };
    });
  };

  return {
    reconcile,
    read,
    reconcileAndRead,
    readControlStatuses,
    readReceipt,
    readLog,
    readLiveLog,
    compact,
    readIndexState: () => stateCache.loadForRead(stateRoot),
  };
}
