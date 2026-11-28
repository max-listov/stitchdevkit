import path from 'node:path';
import { readHostAppsCatalog } from '../../host-apps/catalog.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import {
  createNodeReleaseObservationExporter,
  type NodeReleaseObservationNotification,
} from '../observation/release-exporter.ts';
import { readState } from '../observation/release-state.ts';
import { createReleaseJournalWatch } from './journal-watch.ts';
import { createNodeReleaseLifecycleBinding } from './lifecycle-notifier.ts';
import { createReleaseWakeupDiagnostics } from './wakeup-diagnostics.ts';
import {
  acknowledgeReleaseWakeup,
  readReleaseWakeupAck,
  readReleaseWakeupHead,
} from './wakeup-state.ts';

/** Resident owner of the durable journal tail. No timer exists while caught up. */
export async function startNodeReleaseWakeup(input: {
  profile: HostAppsProfile;
  notify?: (notification: NodeReleaseObservationNotification) => Promise<void>;
  retryMs?: number;
  maxRetryMs?: number;
  onError?: (error: unknown) => void;
}) {
  const { profile } = input;
  const binding = createNodeReleaseLifecycleBinding(profile);
  const notify = input.notify ?? binding.observationNotifier;
  if (!profile.releaseLifecycleTopic || !notify) {
    await binding.close();
    return { close: async () => {}, failed: new Promise<Error>(() => {}) };
  }
  const topic = profile.releaseLifecycleTopic;
  const publish = notify;
  const catalogFile = path.join(profile.stateRoot, 'catalog.json');
  const stateRoot = path.join(
    path.dirname(profile.stateRoot),
    'node-release-observation',
  );
  const exporter = createNodeReleaseObservationExporter({ catalogFile, stateRoot });
  const retryMs = input.retryMs ?? 1_000;
  const maxRetryMs = input.maxRetryMs ?? 30_000;
  let retry = retryMs;
  let stopped = false;
  const lifetime = new AbortController();
  let dirty = false;
  let active: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const diagnostics = input.onError ? null : createReleaseWakeupDiagnostics();
  const onError = input.onError ?? ((error: unknown) => diagnostics?.failed(error));
  const schedule = (delay: number) => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      active = drain().finally(() => {
        active = null;
      });
    }, delay);
  };
  const watcher = createReleaseJournalWatch(() => {
    dirty = true;
    if (!active) schedule(25);
  });
  const refreshWatch = async () => {
    const [catalog, { state }] = await Promise.all([
      readHostAppsCatalog(catalogFile),
      readState(stateRoot),
    ]);
    const roots = new Set([
      ...catalog.deployments.map((entry) => entry.runtimeRoot),
      ...Object.values(state.checkpoints)
        .filter((entry) => entry.accepted || entry.active)
        .map((entry) => entry.runtimeRoot),
    ]);
    await watcher.update([
      { path: catalogFile },
      { path: path.join(stateRoot, 'index.json') },
      ...[...roots].flatMap((root) => [
        { path: path.join(root, 'state/runtime/observation/entries'), directory: true },
        { path: path.join(root, 'state/runtime/observation/retention.json') },
      ]),
    ]);
  };
  async function drain() {
    dirty = false;
    let failed = false;
    try {
      await refreshWatch();
      const { catalogRevision } = await exporter.reconcile(lifetime.signal);
      if (stopped) return;
      const head = await readReleaseWakeupHead(stateRoot);
      const ack = await readReleaseWakeupAck(stateRoot);
      lifetime.signal.throwIfAborted();
      if (head && (ack?.topic !== topic || ack.revision !== head.revision)) {
        await publish({
          schema: 'node-release-observation-change/v1',
          catalogRevision,
          appendedRecords: Math.max(
            0,
            head.sequence - (ack?.topic === topic ? ack.sequence : 0),
          ),
          nextCursor: head.cursor,
        });
        await acknowledgeReleaseWakeup(stateRoot, {
          topic,
          revision: head.revision,
          sequence: head.sequence,
        });
      }
      retry = retryMs;
      diagnostics?.recovered();
    } catch (error) {
      if (
        stopped &&
        lifetime.signal.aborted &&
        (error === lifetime.signal.reason ||
          (error instanceof Error && error.name === 'AbortError'))
      )
        return;
      failed = true;
      onError(error);
    }
    if (failed) {
      schedule(retry);
      retry = Math.min(maxRetryMs, retry * 2);
    } else if (dirty) schedule(25);
  }
  // Arm catalog/index watches before discovery, then reconcile after arming source watches.
  try {
    await watcher.update([
      { path: catalogFile },
      { path: path.join(stateRoot, 'index.json') },
    ]);
  } catch (error) {
    watcher.close();
    await binding.close();
    throw error;
  }
  schedule(0);
  return {
    failed: watcher.failed,
    close: async () => {
      stopped = true;
      lifetime.abort();
      watcher.close();
      if (timer) clearTimeout(timer);
      await binding.close();
      await active;
    },
  };
}
