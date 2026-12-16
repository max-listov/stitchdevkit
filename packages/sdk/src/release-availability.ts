import { z } from 'zod';
import { UtcInstantSchema } from './wire-primitives.ts';

export const TargetBindingStrategySchema = z.enum(['disruptive', 'zero-downtime']);
export type TargetBindingStrategy = z.infer<typeof TargetBindingStrategySchema>;

/**
 * How long a probe's own account of a failure is allowed to be.
 *
 * This is a receipt, not a log: enough for a target, a status and a duration,
 * short enough that a probe cannot turn an outage into a transcript.
 */
export const AVAILABILITY_REASON_MAX_LENGTH = 200;

/** At most this many reasons per outage, taken from its onset. */
export const AVAILABILITY_REASONS_PER_INTERVAL = 4;

/**
 * A ready answer that came after the probe's deadline: the service was slow, not down.
 *
 * A request that outlives its deadline and is then answered as a ready target answers is not an
 * outage, and counting it as one printed a release that failed nobody as sixteen seconds of
 * interruption: three probe requests missed a 2.5s deadline while an independent client in the
 * same window had every one of 3078 requests answered 200, the slowest in 11.2s. The answer is
 * kept as a `ready` sample with this beside it, rather than as a new status, so a reader that
 * knows only `ready | unready | observer-error` still reads the record and still counts it ready.
 */
const AvailabilitySlowAnswerSchema = z.object({
  /** How long the slowest late target took to answer. */
  answerMs: z.number().int().nonnegative(),
  /** The deadline it missed: answers slower than this are slow, not failed. */
  deadlineMs: z.number().int().positive(),
});
export type AvailabilitySlowAnswer = z.infer<typeof AvailabilitySlowAnswerSchema>;

export const ReleaseAvailabilityVerdictSchema = z.union([
  z.enum(['ready', 'unready']),
  z.object({
    status: z.enum(['ready', 'unready']),
    /** Why, in the probe's own words. Truncated rather than refused. */
    reason: z.string().min(1).optional(),
    /** Beside `ready` only: the answer came, after the deadline. Ignored beside `unready`. */
    slow: AvailabilitySlowAnswerSchema.optional(),
  }),
]);
export type ReleaseAvailabilityVerdict = z.infer<typeof ReleaseAvailabilityVerdictSchema>;

/**
 * What a project's probe answers, and what it may say about the answer.
 *
 * The verdict was a bare `'ready' | 'unready'`, so a probe that knew exactly
 * which target had failed and how slowly had nowhere to put it. The obvious
 * workaround does not work: printing from inside the probe writes to the
 * release process's own stdout, and the durable attempt log is a stream of
 * events belonging to spawned commands. Measured on a production node — 13856ms
 * of recorded unavailability against a handoff that reported no interruption at
 * all, and not one word anywhere about which target was down. The number
 * survived; the only thing that could explain it did not.
 */
type ReleaseAvailabilitySampleFunction = (context?: {
  /** Aborted when the observer stops waiting for this sample; a probe that holds a request ends it. */
  signal?: AbortSignal;
}) => Promise<ReleaseAvailabilityVerdict>;

/** Bound a probe's account without discarding it: the first words identify. */
export function boundAvailabilityReason(reason: string): string | null {
  const collapsed = reason.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return null;
  return collapsed.length <= AVAILABILITY_REASON_MAX_LENGTH
    ? collapsed
    : `${collapsed.slice(0, AVAILABILITY_REASON_MAX_LENGTH - 1)}…`;
}

export const ReleaseAvailabilityPolicySchema = z.object({
  probeId: z.string().regex(/^[a-z0-9-]+$/),
  sampleIntervalMs: z.number().int().min(10).max(60_000),
  preWindowMs: z.number().int().nonnegative().max(300_000),
  postWindowMs: z.number().int().nonnegative().max(300_000),
  timeoutMs: z.number().int().min(100).max(900_000),
  /*
   * How long the observer waits for one sample before it records an observer error and aborts the
   * sample's signal; `min(sampleIntervalMs, timeoutMs)` when not named. A probe that waits for a
   * slow answer past the grid names its own bound here, so the observer does not cut it short.
   */
  sampleTimeoutMs: z.number().int().min(10).max(960_000).optional(),
  sample: z.custom<ReleaseAvailabilitySampleFunction>(
    (value) => typeof value === 'function',
    { error: 'availability sample must be a function' },
  ),
});
export type ReleaseAvailabilityPolicy = z.infer<typeof ReleaseAvailabilityPolicySchema>;

export const ReleaseAvailabilitySampleSchema = z.object({
  sampledAt: UtcInstantSchema,
  status: z.enum(['ready', 'unready', 'observer-error']),
  /*
   * Present only where it explains something: a reason beside `ready` is noise,
   * and an observer error keeps the message it used to swallow whole.
   */
  reason: z.string().min(1).max(AVAILABILITY_REASON_MAX_LENGTH).nullable().default(null),
  /*
   * How long the probe itself took. It is half the width of an outage this
   * grid can record — a 2506ms probe on a 3000ms grid makes every single
   * failure 5.5 seconds long — so an error bar computed without it is wrong by
   * nearly half.
   */
  durationMs: z.number().int().nonnegative().nullable().default(null),
  /* Beside `ready` only, and absent when the answer met its deadline. */
  slow: AvailabilitySlowAnswerSchema.optional(),
});
export type ReleaseAvailabilitySample = z.infer<typeof ReleaseAvailabilitySampleSchema>;
/** What a caller writes: a sample with nothing to explain writes no reason. */
export type ReleaseAvailabilitySampleInput = z.input<
  typeof ReleaseAvailabilitySampleSchema
>;

const AvailabilityBaseSchema = z.object({
  targetBindingStrategy: TargetBindingStrategySchema,
  interruptionMs: z.number().int().nonnegative().nullable(),
});
export const ReleaseAvailabilityEvidenceSchema = z
  .discriminatedUnion('status', [
    AvailabilityBaseSchema.extend({
      status: z.literal('unavailable'),
      interruptionMs: z.null(),
      reason: z.string().min(1).max(AVAILABILITY_REASON_MAX_LENGTH),
    }),
    AvailabilityBaseSchema.extend({
      status: z.literal('not-measured'),
      interruptionMs: z.null(),
    }),
    AvailabilityBaseSchema.extend({
      status: z.literal('measured'),
      /*
       * An upper bound, not a duration. A failed sample owns the half-open
       * interval until the next one because the moment of recovery was never
       * observed — so the sum says "no more than this", and nothing shorter
       * than one step of the grid can be recorded at all. Read it beside
       * `resolution` and the per-interval failure count, which is what makes
       * the difference between a real outage and three slow answers visible.
       */
      interruptionMs: z.number().int().nonnegative(),
      /*
       * What the measurement could see. Declared grid and the slowest probe
       * observed: an outage of one failure is about their sum wide, and a node
       * reported 16529ms for three slow answers on a 3000ms grid with a 2506ms
       * probe — arithmetic nobody could do from the receipt, because neither
       * number was in it.
       */
      resolution: z
        .object({
          sampleIntervalMs: z.number().int().positive(),
          slowestSampleMs: z.number().int().nonnegative().nullable().default(null),
        })
        /*
         * `null` for every record written before this was measured, and that is
         * the honest value: the grid those samples were taken on is not
         * recoverable, and inventing one would make the error bar a fiction.
         *
         * Required rather than optional is how 0.56.0 broke reading the lane on
         * every node holding an older verified event — the reader was newer
         * than the record and refused it, so a durable journal became
         * unreadable by the command that owns it. Found by running the command
         * against a production node rather than by a test, because the test
         * that claimed to cover it supplied the field it was meant to omit.
         */
        .nullable()
        .default(null),
      coverage: z.object({ startedAt: UtcInstantSchema, finishedAt: UtcInstantSchema }),
      sampleCount: z.number().int().positive(),
      readySamples: z.number().int().nonnegative(),
      unreadySamples: z.number().int().nonnegative(),
      /*
       * The ready samples whose answer came after the probe's deadline, counted among
       * `readySamples` and outside every interval. Absent when there were none, so a record without
       * slow answers is the record an older writer wrote, and an older reader drops the field and
       * still reads the counts it knows, which sum as before.
       */
      slowAnswers: z
        .object({
          samples: z.number().int().positive(),
          slowestAnswerMs: z.number().int().nonnegative(),
          /* The deadline the slowest answer missed. */
          deadlineMs: z.number().int().positive(),
        })
        .optional(),
      intervals: z.array(
        z.object({
          startedAt: UtcInstantSchema,
          finishedAt: UtcInstantSchema,
          durationMs: z.number().int().nonnegative(),
          /*
           * What the probe said while this outage was happening, from its
           * onset. An outage is explained by how it began, and a long one
           * repeats itself — so the first few are the informative ones and the
           * rest would only make the receipt longer.
           */
          reasons: z
            .array(z.string().min(1).max(AVAILABILITY_REASON_MAX_LENGTH))
            .max(AVAILABILITY_REASONS_PER_INTERVAL)
            .default([]),
          /*
           * How many failures this outage is made of, which is the number that
           * decides whether it is one at all. One failure stretched by the grid
           * and six consecutive failures are different events reported as the
           * same duration, and the duration alone cannot tell them apart.
           */
          unreadySamples: z.number().int().positive().default(1),
        }),
      ),
    }),
    AvailabilityBaseSchema.extend({
      status: z.literal('incomplete'),
      interruptionMs: z.null(),
      sampleCount: z.number().int().nonnegative(),
    }),
    AvailabilityBaseSchema.extend({
      status: z.literal('observer-failed'),
      interruptionMs: z.null(),
      sampleCount: z.number().int().nonnegative(),
      /*
       * An observer error invalidates the whole record, so this is the only
       * place its cause can be read — and the exception used to be caught and
       * dropped, leaving "the observer failed" and nothing else.
       */
      reasons: z
        .array(z.string().min(1).max(AVAILABILITY_REASON_MAX_LENGTH))
        .max(AVAILABILITY_REASONS_PER_INTERVAL)
        .default([]),
    }),
  ])
  .superRefine((evidence, context) => {
    if (evidence.status !== 'measured') return;
    if (evidence.readySamples + evidence.unreadySamples !== evidence.sampleCount) {
      context.addIssue({
        code: 'custom',
        path: ['sampleCount'],
        message: 'availability sample counts must sum to sampleCount',
      });
    }
    if (
      evidence.slowAnswers !== undefined &&
      evidence.slowAnswers.samples > evidence.readySamples
    ) {
      context.addIssue({
        code: 'custom',
        path: ['slowAnswers', 'samples'],
        message: 'slow answers are ready samples and cannot outnumber them',
      });
    }
    const coverageStarted = new Date(evidence.coverage.startedAt).getTime();
    const coverageFinished = new Date(evidence.coverage.finishedAt).getTime();
    if (coverageFinished < coverageStarted) {
      context.addIssue({
        code: 'custom',
        path: ['coverage'],
        message: 'availability coverage must be chronological',
      });
    }
    let previousFinished = coverageStarted;
    let intervalTotal = 0;
    for (const [index, interval] of evidence.intervals.entries()) {
      const started = new Date(interval.startedAt).getTime();
      const finished = new Date(interval.finishedAt).getTime();
      if (
        started < coverageStarted ||
        finished > coverageFinished ||
        started < previousFinished ||
        finished < started ||
        finished - started !== interval.durationMs
      ) {
        context.addIssue({
          code: 'custom',
          path: ['intervals', index],
          message: 'availability intervals must be ordered, exact and inside coverage',
        });
      }
      previousFinished = finished;
      intervalTotal += interval.durationMs;
    }
    if (intervalTotal !== evidence.interruptionMs) {
      context.addIssue({
        code: 'custom',
        path: ['interruptionMs'],
        message: 'availability interruption must equal the interval sum',
      });
    }
  });
export type ReleaseAvailabilityEvidence = z.infer<
  typeof ReleaseAvailabilityEvidenceSchema
>;
