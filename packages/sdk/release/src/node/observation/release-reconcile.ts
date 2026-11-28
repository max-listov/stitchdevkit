import path from 'node:path';
import { readHostAppsCatalog, withHostAppsCatalogLock } from '../../host-apps/catalog.ts';
import {
  type NodeReleaseObservationReconcileResult,
  NodeReleaseObservationReconcileResultSchema,
} from './release-contract.ts';
import type { NodeReleaseObservationNotification } from './release-exporter.ts';
import { opaque } from './release-identity.ts';
import { reconcileSources, type WalkedJournals } from './release-reconcile-pass.ts';
import { lastTemporarySweep, withObservationIndexLock } from './release-state.ts';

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
  notify?: (notification: NodeReleaseObservationNotification) => Promise<void>;
}) {
  const { catalogFile, stateRoot, timeoutMs, retainedRecords } = input;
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
              walkedJournals,
              catalog: await readHostAppsCatalog(catalogFile),
              cutoverDirectory: path.dirname(catalogFile),
            }),
          signal,
        ),
      signal,
    );
    const nextCursor = durable.nextCursor ?? opaque('nro1', { sequence: 0, empty: true });
    const notification =
      durable.appendedRecords === 0
        ? 'not-needed'
        : await deliverNotification(input.notify, timeoutMs, {
            schema: 'node-release-observation-change/v1',
            catalogRevision: durable.catalogRevision,
            appendedRecords: durable.appendedRecords,
            nextCursor,
          });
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

  return reconcile;
}
