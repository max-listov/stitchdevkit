import { z } from 'zod';
import { Sha256HexSchema } from '../../../../src/index.ts';
import { RuntimeIdSchema } from '../../contract/runtime-owner.ts';
import { RuntimeOperationSchema } from '../operation/operation-store.ts';
import { RuntimeOpenChoiceSchema } from '../target/endpoints.ts';
import { RuntimeExternalCloseIntentSchema } from '../target/external-close.ts';
import { RuntimePlanSchema } from '../target/plan.ts';
import {
  CatalogRevisionSchema,
  RuntimeDesiredStateSchema,
  RuntimeTargetLogStreamSchema,
} from './owner-inputs.ts';

export const RuntimeAcceptedSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('accepted'), operation: RuntimeOperationSchema }),
  z.strictObject({
    status: z.literal('idempotency-conflict'),
    operation: RuntimeOperationSchema,
  }),
  z.strictObject({
    status: z.enum(['not-found', 'stale-definition', 'plan-blocked']),
    reason: z.string().min(1),
  }),
]);

export const RuntimeExternalReviewSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('reviewed'),
    intent: RuntimeExternalCloseIntentSchema,
  }),
  z.strictObject({ status: z.literal('not-found'), reason: z.string().min(1) }),
]);

export const RuntimeExternalCloseSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('closed') }),
  z.strictObject({
    status: z.enum([
      'not-found',
      'stale-intent',
      'identity-changed',
      'unknown',
      'refused',
    ]),
    reason: z.string().min(1),
  }),
]);

export const RuntimePlanOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), plan: RuntimePlanSchema }),
  z.strictObject({
    status: z.enum(['not-found', 'stale-definition', 'invalid']),
    reason: z.string().min(1),
  }),
]);

export const RuntimeTransitionPreviewSchema = z.strictObject({
  schema: z.literal('runtime-transition-preview/v1'),
  digest: Sha256HexSchema,
  catalogRevision: CatalogRevisionSchema,
  definitionId: RuntimeIdSchema,
  fromDefinitionRevision: z.number().int().positive(),
  nextDefinitionRevision: z.number().int().positive(),
  desired: RuntimeDesiredStateSchema,
  plan: RuntimePlanSchema,
});

export type RuntimeTransitionPreview = z.infer<typeof RuntimeTransitionPreviewSchema>;

export const RuntimeTransitionPreviewOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), preview: RuntimeTransitionPreviewSchema }),
  z.strictObject({
    status: z.enum(['not-found', 'stale-catalog', 'stale-definition', 'invalid']),
    reason: z.string().min(1),
  }),
]);

export const RuntimeRestartPreviewSchema = z.strictObject({
  schema: z.literal('runtime-restart-preview/v1'),
  digest: Sha256HexSchema,
  catalogRevision: CatalogRevisionSchema,
  definitionId: RuntimeIdSchema,
  fromDefinitionRevision: z.number().int().positive(),
  nextDefinitionRevision: z.number().int().positive(),
  plan: RuntimePlanSchema,
});

export type RuntimeRestartPreview = z.infer<typeof RuntimeRestartPreviewSchema>;

export const RuntimeRestartPreviewOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), preview: RuntimeRestartPreviewSchema }),
  z.strictObject({
    status: z.enum(['not-found', 'stale-catalog', 'stale-definition', 'invalid']),
    reason: z.string().min(1),
  }),
]);

export const RuntimeOpenChoiceOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), choice: RuntimeOpenChoiceSchema }),
  z.strictObject({
    status: z.enum(['not-found', 'stale-binding', 'host-unavailable']),
    reason: z.string().min(1),
  }),
]);

export const RuntimeOperationFrameSchema = z.strictObject({
  schema: z.literal('runtime-operation-frame/v1'),
  epoch: z.uuid(),
  sequence: z.number().int().nonnegative(),
  kind: z.enum(['snapshot', 'change', 'gap']),
  operation: RuntimeOperationSchema,
});

export const RuntimeLogSliceSchema = z.discriminatedUnion('status', [
  z.strictObject({
    schema: z.literal('runtime-log-slice/v1'),
    status: z.literal('ok'),
    operationId: z.uuid(),
    actionId: RuntimeIdSchema,
    lines: z.array(z.string()).max(1_000),
    cursor: z.string().regex(/^b:\d+$/),
    byteLength: z.number().int().nonnegative().max(1_048_576),
  }),
  z.strictObject({
    schema: z.literal('runtime-log-slice/v1'),
    status: z.enum(['not-found', 'gap']),
  }),
]);

export type RuntimeLogSlice = z.infer<typeof RuntimeLogSliceSchema>;

/**
 * A page of what the target itself wrote, which is not what a command did.
 *
 * The operation log above answers "what did this restart do" and is addressed by
 * operation and action. This one answers "what is my service writing" and is
 * addressed by the target, because a service writes to its output whether or not
 * anybody pressed a button.
 *
 * `truncated` names the channel it happened on and carries the first cursor that
 * is available now. A reader that receives an empty page instead draws the wrong
 * conclusion about the service rather than about the log — which is the whole
 * reason this status exists.
 */
export const RuntimeTargetLogSliceSchema = z.discriminatedUnion('status', [
  z.strictObject({
    schema: z.literal('runtime-target-log-slice/v1'),
    status: z.enum(['live', 'ended']),
    stream: RuntimeTargetLogStreamSchema,
    lines: z.array(z.string()).max(1_000),
    /** Opaque: it carries the source's identity as well as the position. */
    cursor: z.string().min(1).max(256),
    /**
     * Where the source ends right now.
     *
     * A reader that only wants what happens next jumps here in one call instead
     * of paging through history it did not ask for. It is the position, not the
     * content: a quiet service answers nothing from it, which is the truthful
     * answer to "what is happening now" when nothing is.
     */
    tailCursor: z.string().min(1).max(256),
    byteLength: z.number().int().nonnegative().max(1_048_576),
    /**
     * How much redaction this page actually had to work with.
     *
     * A reader that merely knows redaction exists reads the page as "safe",
     * while what redaction promises is narrower: exactly the values the operator
     * declared for this action are removed. The two readings differ by a lot on
     * a real service — a live bot's own token sat twenty-six times in its output
     * with an empty allowlist, so there was nothing for the mechanism to cut and
     * nothing wrong with the mechanism. Zero is a legitimate value and the
     * honest signal; without the number the reader cannot tell it from "all
     * clear". Names are never sent, only counts: the name of a secret is a hint
     * about the secret.
     */
    redaction: z.strictObject({
      /** Names the action declares in its `envAllowlist`. */
      declaredNames: z.number().int().nonnegative(),
      /** Of those, the ones this node could resolve to a value and did apply. */
      appliedValues: z.number().int().nonnegative(),
    }),
  }),
  z.strictObject({
    schema: z.literal('runtime-target-log-slice/v1'),
    status: z.literal('truncated'),
    stream: RuntimeTargetLogStreamSchema,
    /** Where reading can start now, on the source that replaced the old one. */
    firstAvailableCursor: z.string().min(1).max(256),
    reason: z.string().min(1).max(256),
  }),
  /**
   * The address was an observation, and the observation is no longer one.
   *
   * Its own word rather than `not-found`, because the two are different facts and
   * only one of them is about the target. `not-found` says this node holds no such
   * thing; this says the node holds it and the paper naming it has expired — ask
   * for the listing again and read on. Collapsed into `not-found` it reads as «the
   * service disappeared», which is the alarming reading of a five-minute timer,
   * and the caller's correct move (re-list) is the one the message argues against.
   */
  z.strictObject({
    schema: z.literal('runtime-target-log-slice/v1'),
    status: z.literal('observation-expired'),
    stream: RuntimeTargetLogStreamSchema,
    reason: z.string().min(1).max(256),
  }),
  z.strictObject({
    schema: z.literal('runtime-target-log-slice/v1'),
    status: z.enum(['not-found', 'unsupported']),
    stream: RuntimeTargetLogStreamSchema,
    reason: z.string().min(1).max(256),
    /**
     * Which channels this target does have, when the node could ask.
     *
     * The set belongs to the target rather than to its kind: pm2 writes both
     * streams into one file when it is told to, and such a target has one
     * combined channel where its neighbour of the same kind has two. A caller
     * that guessed from the kind learns the truth here instead of reading the
     * same file twice under two names.
     */
    availableStreams: z.array(RuntimeTargetLogStreamSchema).max(3).optional(),
  }),
]);

export type RuntimeTargetLogSlice = z.infer<typeof RuntimeTargetLogSliceSchema>;
