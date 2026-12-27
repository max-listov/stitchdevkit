import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { errorRecordText } from '../engine/error-record.ts';
import { ReleaseStageSchema } from '../engine/schema-core.ts';
import type { ObservationJournalRecord } from '../node/observation/observation-event-input.ts';
import { ReleaseLifecycleEventPayloadSchema } from './lifecycle-events-contract.ts';

/**
 * The topic a node offers subscribers, as an opaque name.
 *
 * Named by the node and not by this package on purpose. A topic belongs to the
 * bus it lives on, and the transport that carries it is the node's — binding
 * either one here would make every consumer of the release engine depend on a
 * bus it may not run.
 */
export const ReleaseLifecycleTopicSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-z0-9]+(?:[._:/-][a-z0-9]+)*$/, {
    error: 'release lifecycle topic must be a lowercase dotted or slashed name',
  });

/**
 * The node-owned adapter that carries lifecycle wake-ups.
 *
 * The root-owned node profile declares the bounded local socket used by the
 * scoped library client. A deployment can select neither a socket nor a
 * transport; it can only use the adapter its execution node declared.
 */
const ReleaseLifecycleLibraryTransportSchema = z.strictObject({
  kind: z.literal('stitchwire-events/v1'),
  socketPath: absolutePath('release lifecycle transport socket must be absolute'),
  timeoutMs: z.number().int().min(1_000).max(60_000).default(1_000),
  maxConcurrentNotifications: z.number().int().min(1).max(32).default(8),
});

/*
 * Parse installed command-backed profiles during the operator cutover, but do
 * not execute them. The node surface reports that binding as unavailable until
 * the root-owned profile declares the library client's local Unix socket.
 */
const ReleaseLifecycleCommandTransportSchema = z.strictObject({
  kind: z.literal('stitchwire-events/v1'),
  executable: absolutePath('release lifecycle transport executable must be absolute'),
  timeoutMs: z.number().int().min(50).max(60_000).default(750),
});

export const ReleaseLifecycleTransportSchema = z.union([
  ReleaseLifecycleLibraryTransportSchema,
  ReleaseLifecycleCommandTransportSchema,
]);

/**
 * What a subscriber is handed the moment a run changes state.
 *
 * The same facts the journal already records, and deliberately no more: the
 * notification says *that* the journal moved and what moved in it, so a
 * subscriber that missed one catches up by cursor rather than by asking for a
 * replay. `ownerCursor` is what it catches up from.
 */
export const ReleaseLifecycleNotificationSchema = z.strictObject({
  schema: z.literal('release-lifecycle-change/v1'),
  topic: ReleaseLifecycleTopicSchema,
  identity: ReleaseObservationIdentitySchema,
  invocationId: z.string().min(1),
  attemptId: z.uuid().nullable(),
  sha: GitShaSchema,
  state: ReleaseLifecycleEventPayloadSchema.shape.state,
  stage: ReleaseStageSchema.nullable(),
  transitionOrdinal: z.number().int().nonnegative(),
  occurredAt: UtcInstantSchema,
  ownerCursor: z.string().regex(/^v1-[0-9]{20}$/),
});
export type ReleaseLifecycleNotification = z.infer<
  typeof ReleaseLifecycleNotificationSchema
>;

export type ReleaseLifecycleNotifier = (
  notification: ReleaseLifecycleNotification,
) => Promise<void>;

type ReleaseLifecycleDelivery =
  'not-configured' | 'not-applicable' | 'delivered' | 'failed';

const DEFAULT_LIFECYCLE_NOTIFICATION_TIMEOUT_MS = 1_000;

export function isReleaseLifecycleNotifier(
  value: unknown,
): value is ReleaseLifecycleNotifier {
  return typeof value === 'function';
}

/**
 * Build the notification for one journal record, or nothing.
 *
 * Nothing when the record is not a lifecycle transition — the journal carries
 * other event types, and a subscriber to this topic asked for this one.
 */
export function projectReleaseLifecycleNotification(input: {
  topic: string;
  record: ObservationJournalRecord;
}): ReleaseLifecycleNotification | null {
  if (input.record.eventType !== 'release.lifecycle/v1') return null;
  const payload = ReleaseLifecycleEventPayloadSchema.safeParse(input.record.payload);
  if (!payload.success) return null;
  return ReleaseLifecycleNotificationSchema.parse({
    schema: 'release-lifecycle-change/v1',
    topic: input.topic,
    identity: input.record.observation,
    invocationId: input.record.invocationId,
    attemptId: input.record.attemptId,
    sha: input.record.sha,
    state: payload.data.state,
    stage: payload.data.productionStage,
    transitionOrdinal: payload.data.transitionOrdinal,
    occurredAt: input.record.occurredAt,
    ownerCursor: input.record.cursor,
  });
}

/**
 * Hand the transition to whoever is listening, and never let it decide a
 * release.
 *
 * Bounded and fail-open in every direction: no notifier, an unparseable record,
 * a notifier that throws and a notifier that hangs all end the same way — the
 * journal is already written, the cursor already carries the transition, and a
 * subscriber that missed the notification reads it from there. A release that
 * failed because a bus was down would have made the notification the truth and
 * the journal the copy, which is the wrong way round.
 */
export async function deliverReleaseLifecycleNotification(input: {
  notify: ReleaseLifecycleNotifier | undefined;
  topic: string | undefined;
  record: ObservationJournalRecord | null;
  timeoutMs?: number;
}): Promise<{ delivery: ReleaseLifecycleDelivery; detail: string | null }> {
  if (!input.notify || !input.topic) return { delivery: 'not-configured', detail: null };
  if (!input.record) return { delivery: 'not-applicable', detail: null };
  let notification: ReleaseLifecycleNotification | null;
  try {
    notification = projectReleaseLifecycleNotification({
      topic: input.topic,
      record: input.record,
    });
  } catch (error) {
    return { delivery: 'failed', detail: errorRecordText(error) };
  }
  if (!notification) return { delivery: 'not-applicable', detail: null };
  const timeoutMs = z
    .number()
    .int()
    .min(1)
    .max(60_000)
    .parse(input.timeoutMs ?? DEFAULT_LIFECYCLE_NOTIFICATION_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      input.notify(notification),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Release lifecycle notification timed out')),
          timeoutMs,
        );
      }),
    ]);
    return { delivery: 'delivered', detail: null };
  } catch (error) {
    return { delivery: 'failed', detail: errorRecordText(error) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type ReleaseLifecycleTopic = z.infer<typeof ReleaseLifecycleTopicSchema>;
