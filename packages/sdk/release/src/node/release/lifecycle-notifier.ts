import { stat } from 'node:fs/promises';
import { createWireClient, WireClientError } from '@stitchwire/client';
import { z } from 'zod';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import type { ReleaseLifecycleNotifier } from '../../release/lifecycle-notification.ts';
import type { NodeReleaseObservationNotification } from '../observation/release-exporter.ts';
import { createFittingWireClient } from '../service/wire-client-socket.ts';
import { withNodeStateLock } from '../state-lock.ts';
import {
  readLifecycleDelivery,
  recordLifecycleDelivery,
  reserveLifecycleSequence,
} from './lifecycle-publisher-state.ts';

type NodeReleaseLifecycleBindingStatus = 'not-declared' | 'not-configured' | 'configured';

type NodeReleaseLifecycleBinding = {
  topic: string | undefined;
  notifier: ReleaseLifecycleNotifier | undefined;
  observationNotifier?: (
    notification: NodeReleaseObservationNotification,
  ) => Promise<void>;
  status: NodeReleaseLifecycleBindingStatus;
  adapter: 'stitchwire-events/v1' | null;
  close: () => Promise<void>;
};

const MAX_NOTIFICATION_BYTES = 64 * 1_024;
const MAX_TRANSPORT_DETAIL_BYTES = 1_024;
const PUBLISHER_LOCK = 'release-lifecycle-publisher';

/** The record of a delivery may fail without failing the delivery; the cause is logged, not dropped. */
function deliveryRecordFailed(cause: unknown): void {
  console.error('node-lifecycle-delivery-record-failed', cause);
}

function boundedDetail(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes.slice(0, MAX_TRANSPORT_DETAIL_BYTES)).trim();
}

function transportError(error: unknown): Error {
  if (error instanceof WireClientError) {
    return new Error(
      `Node lifecycle transport ${error.code} (${error.delivery}): ${error.message}`,
      { cause: error },
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Bind the root-owned node profile to the transport-neutral release engine.
 *
 * One scoped library client borrows the node agent's persistent connection. A
 * node-owned publisher epoch and sequence are advanced under one bounded state
 * lock, so overlapping release processes cannot reorder or duplicate sequence
 * identities. The release journal remains the replay source when an event
 * cannot be delivered.
 */
export function createNodeReleaseLifecycleBinding(
  profile: HostAppsProfile,
): NodeReleaseLifecycleBinding {
  if (!profile.releaseLifecycleTopic) {
    return {
      topic: undefined,
      notifier: undefined,
      status: 'not-declared',
      adapter: null,
      close: async () => {},
    };
  }
  if (!profile.releaseLifecycleTransport) {
    return {
      topic: profile.releaseLifecycleTopic,
      notifier: undefined,
      status: 'not-configured',
      adapter: null,
      close: async () => {},
    };
  }

  const transport = profile.releaseLifecycleTransport;
  if (!('socketPath' in transport)) {
    return {
      topic: profile.releaseLifecycleTopic,
      notifier: undefined,
      status: 'not-configured',
      adapter: transport.kind,
      close: async () => {},
    };
  }
  const topic = profile.releaseLifecycleTopic;
  /* Through the same short link the resident listens on, so a long node root still connects. */
  const connected = createFittingWireClient(
    {
      socketPath: transport.socketPath,
      timeoutMs: transport.timeoutMs,
      openTimeoutMs: transport.timeoutMs,
      maxConcurrentRequests: transport.maxConcurrentNotifications,
      maxResponseBytes: 16 * 1_024,
      maxFrameBytes: 16 * 1_024,
    },
    'release-lifecycle-wire',
    createWireClient,
  );
  // tolerates: a connection refused here is answered by each publish that awaits it; nothing else waits on it.
  connected.catch(() => {});
  const pending = new Set<Promise<void>>();
  const lifetime = new AbortController();
  let closed = false;
  const publish = (notification: {
    topic: string;
    cursor: string;
    observedAt: string;
    data: string;
  }) => {
    if (closed) return Promise.reject(new Error('Node lifecycle transport is closed'));
    if (notification.topic !== profile.releaseLifecycleTopic) {
      return Promise.reject(
        new Error('Node lifecycle topic differs from declared topic'),
      );
    }
    if (pending.size >= transport.maxConcurrentNotifications) {
      return Promise.reject(new Error('Node lifecycle transport capacity reached'));
    }
    /*
     * The wait for the publisher lock covers the queue this binding admits, not
     * one publication. The node lets `maxConcurrentNotifications` in at once and
     * then serializes them under this lock, so the last one in a full batch waits
     * for all the others — with a single transport timeout as the budget, a batch
     * the node accepted fails with `node-state-lock-timeout` as soon as each
     * publication takes a normal fraction of its own timeout. That is a capacity
     * the code grants and then denies, and it surfaced as a test that was green
     * alone and red under load.
     */
    const publication = withNodeStateLock(
      {
        stateRoot: profile.stateRoot,
        name: PUBLISHER_LOCK,
        waitMs: transport.timeoutMs * transport.maxConcurrentNotifications,
        signal: lifetime.signal,
      },
      async () => {
        const data = notification.data;
        const bytes = Buffer.byteLength(data);
        if (bytes > MAX_NOTIFICATION_BYTES) {
          throw new Error(
            `Node lifecycle notification exceeds ${MAX_NOTIFICATION_BYTES} bytes`,
          );
        }
        const state = await reserveLifecycleSequence(
          profile.stateRoot,
          notification.topic,
        );
        const client = await connected;
        const outcome = await client
          .publish({
            topic: notification.topic,
            bootId: state.bootId,
            seq: state.seq,
            observedAt: notification.observedAt,
            cursor: notification.cursor,
            data,
          })
          .catch(async (error: unknown) => {
            await recordLifecycleDelivery(profile.stateRoot, {
              topic: notification.topic,
              status: error instanceof WireClientError ? error.delivery : 'unknown',
              failure: error instanceof WireClientError ? error.code : 'transport',
              refusal: null,
              detail: transportError(error).message.slice(0, 512),
            });
            throw error;
          });
        if (!outcome.ok) {
          const detail = boundedDetail(new TextEncoder().encode(outcome.detail));
          /*
           * The node just learned that this topic is not taken. Keeping that
           * answer is the difference between a manifest that advertises episodic
           * delivery nobody can subscribe to and one that says so.
           */
          await recordLifecycleDelivery(profile.stateRoot, {
            topic: notification.topic,
            status: 'refused',
            failure: outcome.failure ?? null,
            refusal: outcome.refusal ?? null,
            detail: detail === '' ? null : detail.slice(0, 512),
          }).catch(deliveryRecordFailed);
          throw new Error(
            `Node lifecycle transport ${outcome.failure}/${outcome.refusal}${detail ? `: ${detail}` : ''}`,
          );
        }
        await recordLifecycleDelivery(profile.stateRoot, {
          topic: notification.topic,
          status: 'delivered',
          failure: null,
          refusal: null,
          detail: null,
        }).catch(deliveryRecordFailed);
      },
    ).catch((error: unknown) => {
      throw transportError(error);
    });
    pending.add(publication);
    // tolerates: the publication's own failure; it reaches the caller through the returned promise, and this branch only keeps the pending set accurate.
    publication.finally(() => pending.delete(publication)).catch(() => undefined);
    return publication;
  };

  return {
    topic: profile.releaseLifecycleTopic,
    notifier: (notification) =>
      publish({
        topic: notification.topic,
        cursor: notification.ownerCursor,
        observedAt: notification.occurredAt,
        data: JSON.stringify(notification),
      }),
    observationNotifier: (notification) =>
      publish({
        topic,
        cursor: notification.nextCursor,
        observedAt: new Date().toISOString(),
        data: JSON.stringify(notification),
      }),
    status: 'configured',
    adapter: transport.kind,
    close: async () => {
      closed = true;
      lifetime.abort(
        new DOMException('Node lifecycle transport is closed', 'AbortError'),
      );
      // tolerates: a client that never connected has nothing to close.
      await connected.then(
        (client) => client.close(),
        () => {},
      );
      await Promise.allSettled([...pending]);
    },
  };
}

export async function describeNodeReleaseLifecycleBinding(
  profile: Pick<HostAppsProfile, 'releaseLifecycleTopic' | 'releaseLifecycleTransport'> &
    Partial<Pick<HostAppsProfile, 'stateRoot'>>,
): Promise<{
  status:
    | 'not-declared'
    | 'not-configured'
    | 'available'
    | 'unavailable'
    | 'topic-refused';
  adapter: 'stitchwire-events/v1' | null;
  /** Why the broker refused this exact topic, when it did. */
  refusal?: string;
}> {
  if (!profile.releaseLifecycleTopic) {
    return { status: 'not-declared', adapter: null };
  }
  if (!profile.releaseLifecycleTransport) {
    return { status: 'not-configured', adapter: null };
  }
  if (!('socketPath' in profile.releaseLifecycleTransport)) {
    return {
      status: 'unavailable',
      adapter: profile.releaseLifecycleTransport.kind,
    };
  }
  let status: 'available' | 'unavailable';
  try {
    const metadata = await stat(profile.releaseLifecycleTransport.socketPath);
    status = metadata.isSocket() ? 'available' : 'unavailable';
  } catch {
    status = 'unavailable';
  }
  /*
   * A reachable socket is not an accepted topic. The last delivery attempt is
   * the only place this node has ever been told the difference, so a refusal
   * that names this exact topic outranks the socket being there.
   */
  if (status === 'available' && profile.stateRoot) {
    const delivery = await readLifecycleDelivery(profile.stateRoot);
    if (
      delivery &&
      delivery.status === 'refused' &&
      delivery.topic === profile.releaseLifecycleTopic
    ) {
      return {
        status: 'topic-refused',
        adapter: profile.releaseLifecycleTransport.kind,
        refusal: [delivery.failure, delivery.refusal, delivery.detail]
          .filter((part): part is string => typeof part === 'string' && part !== '')
          .join(': ')
          .slice(0, 512),
      };
    }
  }
  return {
    status,
    adapter: profile.releaseLifecycleTransport.kind,
  };
}

export const NodeReleaseLifecycleBindingEvidenceSchema = z
  .strictObject({
    status: z.enum([
      'not-declared',
      'not-configured',
      'available',
      'unavailable',
      'topic-refused',
    ]),
    adapter: z.literal('stitchwire-events/v1').nullable(),
    refusal: z.string().min(1).max(512).optional(),
  })
  .default({ status: 'not-configured', adapter: null });
