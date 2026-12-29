import { z } from 'zod';
import { ActorSchema } from '../../../src/actor.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';

/*
 * A delivery is the way of a finished change to a machine: from the moment somebody set out to deliver until
 * the product is installed there. Runs are measured one by one, and none of them says which delivery it was
 * for or what the time between them went to, so a delivery of three hours had to be put together by hand.
 */

export const DeliveryNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);

/** In the order they are shown. Every instant of a delivery belongs to exactly one of them. */
export const DeliveryStageNameSchema = z.enum([
  /** A run of the delivery waited for its place and none of its runs worked. */
  'queue',
  'build',
  /** A check that ran for the first time in this delivery. */
  'first-pass',
  /** A check whose last judged run in this delivery failed. */
  'repeat-after-red',
  /** A check that ran again though nothing of it was red: the code changed, or the run was stopped. */
  'repeat',
  /** A run of the kind `release`. */
  'install',
  /** Nothing of the delivery ran or waited. */
  'pause',
]);
export type DeliveryStageName = z.infer<typeof DeliveryStageNameSchema>;

export const DeliveryStageSchema = z.object({
  stage: DeliveryStageNameSchema,
  /** Its part of the time of the delivery: the parts of all stages add up to it exactly. */
  durationMs: z.int().min(0),
  /** The same with runs that went beside each other counted each: what was spent and not how long it took. */
  spentMs: z.int().min(0),
  /** The runs that spent it. */
  runs: z.int().min(0),
  /** The label that took the most of `durationMs`; `null` for a pause. */
  longest: z.object({ label: z.string().min(1), durationMs: z.int().min(0) }).nullable(),
});
export type DeliveryStage = z.infer<typeof DeliveryStageSchema>;

/** A stretch of the delivery that belongs to one stage and one run, in order and without gaps. */
export const DeliverySpanSchema = z.object({
  stage: DeliveryStageNameSchema,
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  label: z.string().min(1).nullable(),
  runId: z.uuid().nullable(),
});
export type DeliverySpan = z.infer<typeof DeliverySpanSchema>;

/** The stage `queue` by whom the delivery waited for: the first three add up to it exactly. */
export const DeliveryWaitingSchema = z.object({
  /** Only runs of the delivery were in the way, or none was and the run took that long to begin. */
  ownMs: z.int().min(0),
  /** At least one run that is not of the delivery was in the way. */
  othersMs: z.int().min(0),
  /** Nobody can say: the run was kept by an earlier DevKit, or waited for the memory of the machine. */
  unknownMs: z.int().min(0),
  /** Who was in the way, the longest first. Two that were at once are counted each. */
  others: z.array(
    z.object({
      /** `null` with `label`: it was held outside the line. */
      project: z.string().min(1).nullable(),
      label: z.string().min(1).nullable(),
      /** The shared resource it held; `null`: a place. */
      resource: z.string().min(1).nullable(),
      durationMs: z.int().min(0),
    }),
  ),
});
export type DeliveryWaiting = z.infer<typeof DeliveryWaitingSchema>;

const MEASURED = {
  stages: z.array(DeliveryStageSchema),
  spans: z.array(DeliverySpanSchema),
};

/** A delivery as the node keeps it. What its runs say is kept when it ends: runs are dropped with time. */
export const KeptDeliverySchema = z.object({
  id: z.uuid(),
  project: z.string().min(1).max(200),
  /** What is delivered, as `product` of `task-delivery/v1` names it. */
  product: DeliveryNameSchema,
  /** Where to, as `machine` of `task-delivery/v1` names it. */
  machine: DeliveryNameSchema,
  /** Runs of the project with these labels are its runs, beside those that name it (`--delivery`). */
  labels: z.array(z.string().min(1).max(200)),
  /** Until it ends, the runs that name it go before the others (`--first`). */
  goesFirst: z.boolean().default(false),
  startedAt: UtcInstantSchema,
  startedBy: ActorSchema.nullable().default(null),
  end: z
    .object({
      state: z.enum(['installed', 'broken-off']),
      at: UtcInstantSchema,
      build: z.string().min(1).max(200).nullable(),
      reason: z.string().min(1).max(2_000).nullable(),
      ...MEASURED,
      waiting: DeliveryWaitingSchema.nullable().default(null),
    })
    .nullable(),
});
export type KeptDelivery = z.infer<typeof KeptDeliverySchema>;

export const DeliveryHistorySchema = z.object({
  schema: z.literal('delivery-history/v1'),
  /** Oldest first. */
  deliveries: z.array(KeptDeliverySchema),
});

/** A delivery as its readers get it. */
export const NodeDeliverySchema = z.strictObject({
  id: z.uuid(),
  project: z.string().min(1),
  product: DeliveryNameSchema,
  machine: DeliveryNameSchema,
  labels: z.array(z.string()),
  /** It was opened with `--first`: until it ends, the runs that name it go before the others. */
  goesFirst: z.boolean(),
  /**
   * `open`: it goes on. `broken-off`: somebody said so, or it was never ended and nothing of it has run for
   * half a day.
   */
  state: z.enum(['open', 'installed', 'broken-off']),
  startedAt: UtcInstantSchema,
  startedBy: ActorSchema.nullable(),
  /** `null` while it goes on; the last sign of it for one that nobody ended. */
  endedAt: UtcInstantSchema.nullable(),
  /** From the start to the end, or until now. */
  durationMs: z.int().min(0),
  build: z.string().nullable(),
  /** Why it broke off. */
  reason: z.string().nullable(),
  ...MEASURED,
  /** Whom it waited for in line; `null` for one that ended before DevKit kept that: not known, not zero. */
  waiting: DeliveryWaitingSchema.nullable(),
  /**
   * The stage that lost the most time; `null` when none did. Waiting, repeats and pauses are lost whole; of a
   * build, a first pass and an install only what is over the shortest one of an earlier delivery is.
   */
  biggestLoss: z
    .strictObject({
      stage: DeliveryStageNameSchema,
      lostMs: z.int().min(1),
      whole: z.boolean(),
    })
    .nullable(),
});
export type NodeDelivery = z.infer<typeof NodeDeliverySchema>;

/** What `devkit delivery … --json` prints. */
export const NodeDeliveriesSchema = z.strictObject({
  schema: z.literal('node-deliveries/v1'),
  /** The last one started first. */
  deliveries: z.array(NodeDeliverySchema),
  /** Files this version cannot read, by name. */
  unreadable: z.array(z.string()),
});
export type NodeDeliveries = z.infer<typeof NodeDeliveriesSchema>;
