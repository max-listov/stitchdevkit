import { describe, expect, test } from 'bun:test';
import {
  AVAILABILITY_REASON_MAX_LENGTH,
  AVAILABILITY_REASONS_PER_INTERVAL,
  boundAvailabilityReason,
  type ReleaseAvailabilitySampleInput,
} from '../../src/release-availability.ts';
import {
  ReleaseAvailabilityObserver,
  summarizeAvailabilitySamples,
} from '../src/release/availability.ts';

function at(second: number): string {
  return `2026-08-26T00:00:${String(second).padStart(2, '0')}.000Z`;
}

describe("a probe's account of an outage", () => {
  /*
   * The defect this exists for: a release recorded 13856ms of unavailability
   * against a handoff that reported no interruption at all, and nothing
   * anywhere said which target was down. The probe knew — it had the target,
   * the status and the duration in hand at the moment it decided — and the only
   * place to put them was stdout, which the durable attempt log does not carry.
   */
  test('reaches the interval it explains', () => {
    const samples: ReleaseAvailabilitySampleInput[] = [
      { sampledAt: at(0), status: 'ready' },
      { sampledAt: at(1), status: 'unready', reason: 'site=503/120ms' },
      { sampledAt: at(2), status: 'unready', reason: 'site=no-answer/2500ms' },
      { sampledAt: at(3), status: 'ready' },
      { sampledAt: at(4), status: 'ready' },
    ];
    const evidence = summarizeAvailabilitySamples({
      samples,
      complete: true,
      targetBindingStrategy: 'zero-downtime',
      sampleIntervalMs: 3_000,
    });
    if (evidence.status !== 'measured') throw new Error(evidence.status);
    expect(evidence.interruptionMs).toBe(2_000);
    expect(evidence.intervals).toHaveLength(1);
    expect(evidence.intervals[0]?.reasons).toEqual([
      'site=503/120ms',
      'site=no-answer/2500ms',
    ]);
  });

  test('belongs to its own outage and not the next one', () => {
    const evidence = summarizeAvailabilitySamples({
      samples: [
        { sampledAt: at(0), status: 'ready' },
        { sampledAt: at(1), status: 'unready', reason: 'first outage' },
        { sampledAt: at(2), status: 'ready' },
        { sampledAt: at(3), status: 'unready', reason: 'second outage' },
        { sampledAt: at(4), status: 'ready' },
      ],
      complete: true,
      targetBindingStrategy: 'zero-downtime',
      sampleIntervalMs: 3_000,
    });
    if (evidence.status !== 'measured') throw new Error(evidence.status);
    expect(evidence.intervals.map((interval) => interval.reasons)).toEqual([
      ['first outage'],
      ['second outage'],
    ]);
  });

  /*
   * A stuck target repeats one sentence every interval. Four copies explain no
   * more than one, and a receipt that grows with the length of the outage is a
   * log wearing a receipt's name.
   */
  test('is bounded in number and deduplicated', () => {
    const stuck = (index: number): ReleaseAvailabilitySampleInput => ({
      sampledAt: at(index + 1),
      status: 'unready',
      reason: index < 2 ? 'api=502/40ms' : `site=timeout/${index}`,
    });
    const samples: ReleaseAvailabilitySampleInput[] = [
      { sampledAt: at(0), status: 'ready' },
      ...Array.from({ length: 12 }, (_unused, index) => stuck(index)),
      { sampledAt: at(13), status: 'ready' },
    ];
    const evidence = summarizeAvailabilitySamples({
      samples,
      complete: true,
      targetBindingStrategy: 'zero-downtime',
      sampleIntervalMs: 3_000,
    });
    if (evidence.status !== 'measured') throw new Error(evidence.status);
    const reasons = evidence.intervals[0]?.reasons ?? [];
    expect(reasons).toHaveLength(AVAILABILITY_REASONS_PER_INTERVAL);
    expect(reasons.filter((reason) => reason === 'api=502/40ms')).toHaveLength(1);
    expect(new Set(reasons).size).toBe(reasons.length);
  });

  test('is bounded in length rather than refused', () => {
    const bounded = boundAvailabilityReason('x'.repeat(5_000));
    expect(bounded).toHaveLength(AVAILABILITY_REASON_MAX_LENGTH);
    expect(boundAvailabilityReason('  spread   over\nlines  ')).toBe('spread over lines');
    expect(boundAvailabilityReason('   ')).toBeNull();
  });

  test('is discarded where it would explain nothing', async () => {
    const observer = new ReleaseAvailabilityObserver(
      {
        probeId: 'public',
        sampleIntervalMs: 10,
        preWindowMs: 0,
        postWindowMs: 0,
        timeoutMs: 1_000,
        sample: async () => ({ status: 'ready', reason: 'everything is fine' }),
      },
      'zero-downtime',
    );
    await observer.start();
    const evidence = await observer.stop(true);
    if (evidence.status !== 'measured') throw new Error(evidence.status);
    expect(evidence.intervals).toBeEmpty();
    expect(evidence.unreadySamples).toBe(0);
  });

  /*
   * An observer error invalidates the whole record, so this is the only place
   * its cause could ever be read — and the exception used to be caught and
   * dropped, leaving "the observer failed" and nothing else.
   */
  test('survives the exception that used to be swallowed', async () => {
    const observer = new ReleaseAvailabilityObserver(
      {
        probeId: 'public',
        sampleIntervalMs: 10,
        preWindowMs: 0,
        postWindowMs: 0,
        timeoutMs: 1_000,
        sample: () => Promise.reject(new Error('probe blew up reading the response')),
      },
      'zero-downtime',
    );
    await observer.start();
    const evidence = await observer.stop(true);
    if (evidence.status !== 'observer-failed') throw new Error(evidence.status);
    expect(evidence.reasons).toEqual(['probe blew up reading the response']);
  });

  test('accepts the bare verdict a probe with nothing to add returns', async () => {
    const statuses: Array<'ready' | 'unready'> = ['unready', 'ready'];
    let index = 0;
    const observer = new ReleaseAvailabilityObserver(
      {
        probeId: 'public',
        sampleIntervalMs: 10,
        preWindowMs: 0,
        postWindowMs: 0,
        timeoutMs: 1_000,
        sample: async () => statuses[Math.min(index++, statuses.length - 1)] ?? 'ready',
      },
      'zero-downtime',
    );
    await observer.start();
    const evidence = await observer.stop(true);
    if (evidence.status !== 'measured') throw new Error(evidence.status);
    expect(evidence.intervals[0]?.reasons).toEqual([]);
  });
});
