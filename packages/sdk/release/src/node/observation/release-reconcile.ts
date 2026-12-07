import path from 'node:path';
import { withHostAppsCatalogLock } from '../../host-apps/catalog.ts';
import {
  type NodeReleaseObservationPage,
  NodeReleaseObservationReadInputSchema,
  type NodeReleaseObservationReconcileResult,
  NodeReleaseObservationReconcileResultSchema,
} from './release-contract.ts';
import type { NodeReleaseObservationNotification } from './release-exporter.ts';
import { opaque } from './release-identity.ts';
import {
  buildObservationPageFromState,
  finalizeObservationPage,
} from './release-read.ts';
import { reconcileSources, type WalkedJournals } from './release-reconcile-pass.ts';
import { lastTemporarySweep, withObservationIndexLock } from './release-state.ts';
import type { ObservationIndexStateCache } from './release-state-cache.ts';

async function deliverNotification(
  notify:
    | ((notification: NodeReleaseObservationNotification) => Promise<void>)
    | undefined,
  timeoutMs: number,
  notification: NodeReleaseObservationNotification,
): Promise<'not-configured' | 'delivered' | 'failed'> {
  if (!notify) return 'not-configured';
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      notify(notification),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('Node notification timed out')),
          timeoutMs,
        );
      }),
    ]);
    return 'delivered';
  } catch {
    return 'failed';
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

/**
 * Tell the node's lane that it has accepted an invocation for a deployment.
 *
 * Everything the lane merges is a journal it was pointed at, and the only thing
 * that pointed at one was the host catalog. A deployment enters the catalog
 * after a verified release, so the first release of a new application is never
 * there while it runs — and if it fails, never at all. Three failed attempts
 * and one live-but-unverified revision therefore produced zero events, and a
 * reader watching the node's feed saw not a failure but *nothing*, which reads
 * as "no release happened". Observability that begins after success is not
 * observability.
 *
 * This is membership, not desired state: it says the node is following a
 * journal, never that the deployment should be running. An identity already
 * following a different runtime root is a conflict and is refused rather than
 * repointed — two roots answering to one identity is the shape the lane exists
 * to report, not to resolve.
 */

export function createNodeReleaseObservationReconciler(input: {
  catalogFile: string;
  stateRoot: string;
  timeoutMs: number;
  retainedRecords: number;
  retainedBytes?: number;
  stateCache?: ObservationIndexStateCache;
  notify?: (notification: NodeReleaseObservationNotification) => Promise<void>;
}) {
  const {
    catalogFile,
    stateRoot,
    timeoutMs,
    retainedRecords,
    retainedBytes,
    stateCache,
  } = input;
  /**
   * What each source's journal looked like when this process last walked it.
   *
   * Per exporter instance and bounded by the number of registered applications,
   * which is the same bound the catalog already imposes. A restart forgets it and
   * walks once, which is correct: the memory is an optimisation, never a record.
   */
  const walkedJournals: WalkedJournals = new Map();
  /*
   * A new exporter sweeps soon after it starts, then at most once per interval.
   *
   * The interval is remembered per state root for the whole process, which is what
   * keeps a busy node from listing the directory on every publication — but a
   * freshly built exporter is the same situation as a freshly started process, and
   * it must not inherit somebody else's "already swept".
   */
  lastTemporarySweep.delete(stateRoot);

  const notifyAfterReconcile = async (durable: {
    appendedRecords: number;
    catalogRevision: number;
    nextCursor: string | undefined;
  }): Promise<'not-configured' | 'not-needed' | 'delivered' | 'failed'> => {
    if (durable.appendedRecords === 0) return 'not-needed';
    const nextCursor = durable.nextCursor ?? opaque('nro1', { sequence: 0, empty: true });
    return deliverNotification(input.notify, timeoutMs, {
      schema: 'node-release-observation-change/v1',
      catalogRevision: durable.catalogRevision,
      appendedRecords: durable.appendedRecords,
      nextCursor,
    });
  };

  const reconcile = async (
    signal?: AbortSignal,
  ): Promise<NodeReleaseObservationReconcileResult> => {
    const durable = await withHostAppsCatalogLock(
      catalogFile,
      () =>
        withObservationIndexLock(
          stateRoot,
          async () =>
            reconcileSources({
              catalogFile,
              stateRoot,
              retainedRecords,
              ...(retainedBytes !== undefined ? { retainedBytes } : {}),
              walkedJournals,
              cutoverDirectory: path.dirname(catalogFile),
              ...(stateCache ? { stateCache } : {}),
            }),
          signal,
        ),
      signal,
    );
    const notification = await notifyAfterReconcile(durable);
    return NodeReleaseObservationReconcileResultSchema.parse({
      schema: 'node-release-observation-reconcile/v1',
      catalogRevision: durable.catalogRevision,
      inspectedSources: durable.inspectedSources,
      appendedRecords: durable.appendedRecords,
      duplicateRecords: durable.duplicateRecords,
      retiredSources: durable.retiredSources,
      notification,
    });
  };

  const reconcileAndRead = async (
    rawInput: unknown = {},
    signal?: AbortSignal,
  ): Promise<NodeReleaseObservationPage> => {
    const request = NodeReleaseObservationReadInputSchema.parse(rawInput);
    const outcome = await withHostAppsCatalogLock(
      catalogFile,
      () =>
        withObservationIndexLock(
          stateRoot,
          async () => {
            const durable = await reconcileSources({
              catalogFile,
              stateRoot,
              retainedRecords,
              ...(retainedBytes !== undefined ? { retainedBytes } : {}),
              walkedJournals,
              cutoverDirectory: path.dirname(catalogFile),
              ...(stateCache ? { stateCache } : {}),
            });
            const built = await buildObservationPageFromState({
              stateRoot,
              catalogFile,
              state: durable.state,
              unknownKeys: durable.unknownKeys,
              request,
            });
            return { durable, ...built };
          },
          signal,
        ),
      signal,
    );
    await notifyAfterReconcile(outcome.durable);
    return finalizeObservationPage(outcome.page, outcome.notice);
  };

  return { reconcile, reconcileAndRead };
}
