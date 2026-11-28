import type { z } from 'zod';
import {
  AVAILABILITY_REASONS_PER_INTERVAL,
  boundAvailabilityReason,
  type ReleaseAvailabilityEvidence,
  type ReleaseAvailabilityPolicy,
  type ReleaseAvailabilitySample,
  type ReleaseAvailabilitySampleInput,
  ReleaseAvailabilitySampleSchema,
  ReleaseAvailabilityVerdictSchema,
  type TargetBindingStrategySchema,
} from '../../../src/release-availability.ts';

/**
 * The probe's own account of a run of failures, bounded and deduplicated.
 *
 * A stuck target repeats one sentence every interval, and four copies of it
 * explain no more than one does — while two different sentences are two
 * different failures and both are worth the space.
 */
function collectReasons(samples: readonly ReleaseAvailabilitySample[]): string[] {
  const reasons: string[] = [];
  for (const sample of samples) {
    if (sample.reason === null || reasons.includes(sample.reason)) continue;
    reasons.push(sample.reason);
    if (reasons.length === AVAILABILITY_REASONS_PER_INTERVAL) break;
  }
  return reasons;
}

/** Failed samples own the half-open interval until the next sample. */
export function summarizeAvailabilitySamples(input: {
  /* The input shape, so a caller with nothing to explain writes nothing. */
  samples: ReleaseAvailabilitySampleInput[];
  complete: boolean;
  targetBindingStrategy: z.infer<typeof TargetBindingStrategySchema>;
  /* The grid the samples were taken on, without which the sum is unreadable. */
  sampleIntervalMs: number;
}): ReleaseAvailabilityEvidence {
  const samples = input.samples.map((sample) =>
    ReleaseAvailabilitySampleSchema.parse(sample),
  );
  if (samples.some((sample) => sample.status === 'observer-error')) {
    return {
      status: 'observer-failed',
      targetBindingStrategy: input.targetBindingStrategy,
      interruptionMs: null,
      sampleCount: samples.length,
      reasons: collectReasons(
        samples.filter((sample) => sample.status === 'observer-error'),
      ),
    };
  }
  if (!input.complete || samples.length < 2 || samples.at(-1)?.status === 'unready') {
    return {
      status: 'incomplete',
      targetBindingStrategy: input.targetBindingStrategy,
      interruptionMs: null,
      sampleCount: samples.length,
    };
  }
  const firstSample = samples[0];
  const lastSample = samples.at(-1);
  if (!firstSample || !lastSample)
    throw new Error('Complete availability coverage is empty');
  const intervals: Array<{
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    reasons: string[];
    unreadySamples: number;
  }> = [];
  let outageStart: string | null = null;
  let outageSamples: ReleaseAvailabilitySample[] = [];
  for (const sample of samples) {
    if (sample.status === 'unready') {
      if (outageStart === null) outageStart = sample.sampledAt;
      outageSamples.push(sample);
    }
    if (sample.status === 'ready' && outageStart !== null) {
      intervals.push({
        startedAt: outageStart,
        finishedAt: sample.sampledAt,
        durationMs:
          new Date(sample.sampledAt).getTime() - new Date(outageStart).getTime(),
        reasons: collectReasons(outageSamples),
        unreadySamples: outageSamples.length,
      });
      outageStart = null;
      outageSamples = [];
    }
  }
  const measuredDurations = samples
    .map((sample) => sample.durationMs)
    .filter((duration): duration is number => duration !== null);
  return {
    status: 'measured',
    targetBindingStrategy: input.targetBindingStrategy,
    interruptionMs: intervals.reduce((sum, interval) => sum + interval.durationMs, 0),
    resolution: {
      sampleIntervalMs: input.sampleIntervalMs,
      slowestSampleMs:
        measuredDurations.length === 0 ? null : Math.max(...measuredDurations),
    },
    coverage: { startedAt: firstSample.sampledAt, finishedAt: lastSample.sampledAt },
    sampleCount: samples.length,
    readySamples: samples.filter((sample) => sample.status === 'ready').length,
    unreadySamples: samples.filter((sample) => sample.status === 'unready').length,
    intervals,
  };
}

export class ReleaseAvailabilityObserver {
  private readonly samples: ReleaseAvailabilitySample[] = [];
  private running = false;
  private timedOut = false;
  private loop: Promise<void> | null = null;

  constructor(
    private readonly policy: ReleaseAvailabilityPolicy,
    private readonly targetBindingStrategy: z.infer<typeof TargetBindingStrategySchema>,
  ) {}

  private async sample(): Promise<void> {
    const sampledAt = new Date().toISOString();
    const startedAt = Date.now();
    try {
      const verdict = await Promise.race([
        this.policy.sample(),
        Bun.sleep(Math.min(this.policy.sampleIntervalMs, this.policy.timeoutMs)).then(
          () => {
            throw new Error('availability sample timed out');
          },
        ),
      ]);
      const parsed = ReleaseAvailabilityVerdictSchema.parse(verdict);
      const status = typeof parsed === 'string' ? parsed : parsed.status;
      const reason =
        typeof parsed === 'string' || parsed.reason === undefined
          ? null
          : boundAvailabilityReason(parsed.reason);
      /* A reason beside `ready` explains nothing and only lengthens a receipt. */
      this.samples.push({
        sampledAt,
        status,
        reason: status === 'ready' ? null : reason,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      this.samples.push({
        sampledAt,
        status: 'observer-error',
        reason: boundAvailabilityReason(
          error instanceof Error ? error.message : String(error),
        ),
        durationMs: Date.now() - startedAt,
      });
    }
  }

  async start(): Promise<void> {
    this.running = true;
    await this.sample();
    const deadline = Date.now() + this.policy.timeoutMs;
    this.loop = (async () => {
      while (this.running && Date.now() < deadline) {
        await Bun.sleep(this.policy.sampleIntervalMs);
        if (this.running) await this.sample();
      }
      if (this.running) {
        this.timedOut = true;
        this.running = false;
      }
    })();
    if (this.policy.preWindowMs > 0) await Bun.sleep(this.policy.preWindowMs);
  }

  async stop(complete: boolean): Promise<ReleaseAvailabilityEvidence> {
    if (this.policy.postWindowMs > 0) await Bun.sleep(this.policy.postWindowMs);
    await this.sample();
    this.running = false;
    await this.loop;
    return summarizeAvailabilitySamples({
      samples: this.samples,
      complete: complete && !this.timedOut,
      targetBindingStrategy: this.targetBindingStrategy,
      sampleIntervalMs: this.policy.sampleIntervalMs,
    });
  }
}
