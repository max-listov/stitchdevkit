import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../../src/fs-presence.ts';
import { createPathWatch } from '../../../../src/path-watch.ts';
import { readHostAppsCatalog } from '../../host-apps/catalog.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import {
  createNodeReleaseObservationExporter,
  type NodeReleaseObservationNotification,
} from '../observation/release-exporter.ts';
import { ObservationIndexRefusedError, readState } from '../observation/release-state.ts';
import { createNodeReleaseLifecycleBinding } from './lifecycle-notifier.ts';
import { createReleaseWakeupDiagnostics } from './wakeup-diagnostics.ts';
import {
  acknowledgeReleaseWakeup,
  readReleaseWakeupAck,
  readReleaseWakeupHead,
} from './wakeup-state.ts';

/**
 * One confirmation retry distinguishes a transient write race from an immutable on-disk schema
 * error; after two identical failures on unchanged files, wakeup parks until fs.watch sees a write.
 */
const MAX_UNCHANGED_SCHEMA_FAILURE_ATTEMPTS = 2;

function isDeterministicSchemaFailure(error: unknown): boolean {
  return (
    error instanceof z.ZodError ||
    error instanceof SyntaxError ||
    (error instanceof ObservationIndexRefusedError &&
      error.reason === 'observation-index-invalid')
  );
}

async function watchedFileFingerprint(filePath: string): Promise<string | null> {
  try {
    const metadata = await lstat(filePath, { bigint: true });
    if (!metadata.isFile() || metadata.isSymbolicLink()) return null;
    return `file:${metadata.dev}:${metadata.ino}:${metadata.mtimeNs}:${metadata.ctimeNs}:${metadata.size}`;
  } catch (error: unknown) {
    // tolerates: missing or unreadable watched path returns absent or null so parking only applies to unchanged regular files.
    return isMissing(error) ? 'absent' : null;
  }
}

async function readWatchedStateFingerprint(
  catalogFile: string,
  stateRoot: string,
): Promise<string | null> {
  const [catalogKey, indexKey] = await Promise.all([
    watchedFileFingerprint(catalogFile),
    watchedFileFingerprint(path.join(stateRoot, 'index.json')),
  ]);
  if (catalogKey === null || indexKey === null) return null;
  return `${catalogKey}|${indexKey}`;
}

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
  let watchGeneration = 0;
  let settledSchemaFailure:
    | { scope: 'catalog-index'; fingerprint: string; attempts: number }
    | { scope: 'reconcile'; watchGeneration: number; attempts: number }
    | null = null;
  const diagnostics = input.onError ? null : createReleaseWakeupDiagnostics();
  const reportError = (error: unknown, settled = false) => {
    if (input.onError) input.onError(error);
    else diagnostics?.failed(error, settled ? { settled: true } : undefined);
  };
  const schedule = (delay: number) => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      active = drain().finally(() => {
        active = null;
      });
    }, delay);
  };
  const watcher = createPathWatch(() => {
    watchGeneration += 1;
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
      {
        path: path.join(path.dirname(catalogFile), 'identity-cutovers', 'receipts'),
        directory: true,
      },
      ...[...roots].flatMap((root) => [
        {
          path: path.join(root, 'state/runtime/observation/entries'),
          directory: true as const,
        },
        { path: path.join(root, 'state/runtime/observation/retention.json') },
      ]),
    ]);
  };
  const drain = async () => {
    dirty = false;
    const startGeneration = watchGeneration;
    const fingerprintBefore = await readWatchedStateFingerprint(catalogFile, stateRoot);
    if (settledSchemaFailure !== null) {
      if (settledSchemaFailure.scope === 'catalog-index') {
        if (
          fingerprintBefore !== null &&
          fingerprintBefore === settledSchemaFailure.fingerprint &&
          settledSchemaFailure.attempts >= MAX_UNCHANGED_SCHEMA_FAILURE_ATTEMPTS
        ) {
          return;
        }
        if (fingerprintBefore !== settledSchemaFailure.fingerprint) {
          settledSchemaFailure = null;
        }
      } else if (
        startGeneration === settledSchemaFailure.watchGeneration &&
        settledSchemaFailure.attempts >= MAX_UNCHANGED_SCHEMA_FAILURE_ATTEMPTS
      ) {
        return;
      } else if (startGeneration !== settledSchemaFailure.watchGeneration) {
        settledSchemaFailure = null;
      }
    }
    let failed = false;
    let settled = false;
    let immediateRetry = false;
    let phase: 'refresh-watch' | 'reconcile' | 'delivery' = 'refresh-watch';
    try {
      await refreshWatch();
      phase = 'reconcile';
      const { catalogRevision } = await exporter.reconcile(lifetime.signal);
      if (stopped) return;
      const head = await readReleaseWakeupHead(stateRoot);
      phase = 'delivery';
      const ack = await readReleaseWakeupAck(stateRoot);
      lifetime.signal.throwIfAborted();
      if (head && (ack?.topic !== topic || ack.revision !== head.revision)) {
        await notify({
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
      settledSchemaFailure = null;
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
      if (phase === 'refresh-watch' && isDeterministicSchemaFailure(error)) {
        const fingerprintAfter = await readWatchedStateFingerprint(
          catalogFile,
          stateRoot,
        );
        if (
          fingerprintBefore !== null &&
          fingerprintBefore === fingerprintAfter &&
          watchGeneration === startGeneration
        ) {
          const attempts =
            settledSchemaFailure?.scope === 'catalog-index' &&
            settledSchemaFailure.fingerprint === fingerprintAfter
              ? settledSchemaFailure.attempts + 1
              : 1;
          settledSchemaFailure = {
            scope: 'catalog-index',
            fingerprint: fingerprintAfter,
            attempts,
          };
          settled = attempts >= MAX_UNCHANGED_SCHEMA_FAILURE_ATTEMPTS;
        } else {
          settledSchemaFailure = null;
          immediateRetry = true;
        }
      } else if (phase === 'reconcile' && isDeterministicSchemaFailure(error)) {
        if (watchGeneration === startGeneration) {
          const attempts =
            settledSchemaFailure?.scope === 'reconcile' &&
            settledSchemaFailure.watchGeneration === startGeneration
              ? settledSchemaFailure.attempts + 1
              : 1;
          settledSchemaFailure = {
            scope: 'reconcile',
            watchGeneration: startGeneration,
            attempts,
          };
          settled = attempts >= MAX_UNCHANGED_SCHEMA_FAILURE_ATTEMPTS;
        } else {
          settledSchemaFailure = null;
          immediateRetry = true;
        }
      } else {
        settledSchemaFailure = null;
      }
      reportError(error, settled);
    }
    if (failed) {
      if (immediateRetry) {
        schedule(25);
      } else if (!settled) {
        schedule(retry);
        retry = Math.min(maxRetryMs, retry * 2);
      }
    } else if (dirty) schedule(25);
  };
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
