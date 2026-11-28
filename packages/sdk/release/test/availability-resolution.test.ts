import { describe, expect, test } from 'bun:test';
import {
  ReleaseAvailabilityEvidenceSchema,
  type ReleaseAvailabilitySampleInput,
} from '../../src/release-availability.ts';
import {
  ReleaseAvailabilityObserver,
  summarizeAvailabilitySamples,
} from '../src/release/availability.ts';
import { describeServiceAvailability } from '../src/release/result.ts';

function at(second: number): string {
  return `2026-08-26T00:00:${String(second).padStart(2, '0')}.000Z`;
}

/** Three slow answers on a coarse grid — the shape that read as an outage. */
const THREE_SLOW_ANSWERS: ReleaseAvailabilitySampleInput[] = [
  { sampledAt: at(0), status: 'ready', durationMs: 300 },
  {
    sampledAt: at(1),
    status: 'unready',
    reason: 'site=timeout/2506ms',
    durationMs: 2_506,
  },
  { sampledAt: at(6), status: 'ready', durationMs: 320 },
  {
    sampledAt: at(11),
    status: 'unready',
    reason: 'site=timeout/2506ms',
    durationMs: 2_506,
  },
  { sampledAt: at(16), status: 'ready', durationMs: 310 },
];

describe('an interruption reported with the resolution that produced it', () => {
  /*
   * The defect: a node reported 16529ms of unavailability built from three
   * single slow answers on a 3000ms grid with a 2506ms probe. Every one of
   * those numbers is needed to read the first, and only the first was recorded.
   */
  test('carries the grid it was measured on', () => {
    const evidence = summarizeAvailabilitySamples({
      samples: THREE_SLOW_ANSWERS,
      complete: true,
      targetBindingStrategy: 'zero-downtime',
      sampleIntervalMs: 3_000,
    });
    if (evidence.status !== 'measured') throw new Error(evidence.status);
    expect(evidence.resolution).toEqual({
      sampleIntervalMs: 3_000,
      slowestSampleMs: 2_506,
    });
  });

  /*
   * The number that decides whether an outage is one at all. One failure
   * stretched by the grid and six consecutive failures are different events
   * with the same duration, and the duration alone cannot separate them.
   */
  test('says how many failures each outage is made of', () => {
    const stretched = summarizeAvailabilitySamples({
      samples: THREE_SLOW_ANSWERS,
      complete: true,
      targetBindingStrategy: 'zero-downtime',
      sampleIntervalMs: 3_000,
    });
    const sustained = summarizeAvailabilitySamples({
      samples: [
        { sampledAt: at(0), status: 'ready', durationMs: 300 },
        { sampledAt: at(1), status: 'unready', reason: 'api=502', durationMs: 40 },
        { sampledAt: at(4), status: 'unready', reason: 'api=502', durationMs: 40 },
        { sampledAt: at(7), status: 'unready', reason: 'api=502', durationMs: 40 },
        { sampledAt: at(11), status: 'ready', durationMs: 300 },
      ],
      complete: true,
      targetBindingStrategy: 'zero-downtime',
      sampleIntervalMs: 3_000,
    });
    if (stretched.status !== 'measured') throw new Error(stretched.status);
    if (sustained.status !== 'measured') throw new Error(sustained.status);

    /* Both are ten seconds. Only the composition tells them apart. */
    expect(stretched.interruptionMs).toBe(10_000);
    expect(sustained.interruptionMs).toBe(10_000);
    expect(stretched.intervals.map((interval) => interval.unreadySamples)).toEqual([
      1, 1,
    ]);
    expect(sustained.intervals.map((interval) => interval.unreadySamples)).toEqual([3]);
  });

  test('is named an upper bound where a person reads it', () => {
    const evidence = summarizeAvailabilitySamples({
      samples: THREE_SLOW_ANSWERS,
      complete: true,
      targetBindingStrategy: 'zero-downtime',
      sampleIntervalMs: 3_000,
    });
    const line = describeServiceAvailability(evidence);
    expect(line).toContain('at most 10.000s');
    expect(line).toContain('2 outage(s) of 1+1 failed sample(s)');
    expect(line).toContain('3.0s grid, 2.5s slowest probe');
  });

  test('says nothing about a grid when nothing was interrupted', () => {
    const evidence = summarizeAvailabilitySamples({
      samples: [
        { sampledAt: at(0), status: 'ready' },
        { sampledAt: at(3), status: 'ready' },
      ],
      complete: true,
      targetBindingStrategy: 'zero-downtime',
      sampleIntervalMs: 3_000,
    });
    expect(describeServiceAvailability(evidence)).toContain('no interruption observed');
  });

  test('reports an unmeasured record as the state it is, with the reason', () => {
    expect(
      describeServiceAvailability({
        status: 'not-measured',
        targetBindingStrategy: 'zero-downtime',
        interruptionMs: null,
      }),
    ).toBe(
      '  service policy zero-downtime · downtime not measured: no availability probe measured this release and no process activation was recorded',
    );
  });

  /*
   * A service with no port has nothing to probe, and its releases said `downtime not measured`
   * while the supervisor had timed the restart. That time is said now, as the bound it is.
   */
  test('without a probe, the supervisor’s own restart time is the downtime, or the line says why there is none', () => {
    const unprobed: Parameters<typeof describeServiceAvailability>[0] = {
      status: 'not-measured',
      targetBindingStrategy: 'disruptive',
      interruptionMs: null,
    };
    expect(
      describeServiceAvailability(unprobed, {
        interruptionMs: 1_234,
        actions: { bot: 'reconcile' },
      }),
    ).toBe(
      '  service policy disruptive · downtime at most 1.234s by the supervisor, from the first restart to the new processes read back; no availability probe measured this release',
    );
    expect(
      describeServiceAvailability(unprobed, {
        interruptionMs: null,
        actions: { bot: 'skip' },
      }),
    ).toContain('no process was restarted');
    expect(
      describeServiceAvailability(unprobed, {
        interruptionMs: null,
        actions: { bot: 'reconcile' },
      }),
    ).toContain('the supervisor kept no restart time');
  });

  /*
   * A probe that never says how long it took leaves half the error bar
   * unknowable, and inventing a number would be worse than admitting it.
   */
  test('admits an unknown probe duration rather than guessing one', () => {
    const evidence = summarizeAvailabilitySamples({
      samples: [
        { sampledAt: at(0), status: 'ready' },
        { sampledAt: at(1), status: 'unready' },
        { sampledAt: at(6), status: 'ready' },
      ],
      complete: true,
      targetBindingStrategy: 'zero-downtime',
      sampleIntervalMs: 3_000,
    });
    if (evidence.status !== 'measured') throw new Error(evidence.status);
    expect(evidence.resolution?.slowestSampleMs).toBeNull();
    expect(describeServiceAvailability(evidence)).not.toContain('slowest probe');
  });

  /*
   * An older record predates the field entirely, and the first version of this
   * test supplied the field it was meant to omit — so it proved that
   * `slowestSampleMs` defaults and claimed to prove back-compatibility. The
   * lane was unreadable on every node holding a pre-0.56.0 verified event, and
   * what found it was running the command against a production node.
   */
  test('reads a record written before the resolution existed', () => {
    const parsed = ReleaseAvailabilityEvidenceSchema.parse({
      status: 'measured',
      targetBindingStrategy: 'zero-downtime',
      interruptionMs: 5_000,
      coverage: { startedAt: at(0), finishedAt: at(16) },
      sampleCount: 3,
      readySamples: 2,
      unreadySamples: 1,
      intervals: [{ startedAt: at(1), finishedAt: at(6), durationMs: 5_000 }],
    });
    if (parsed.status !== 'measured') throw new Error(parsed.status);
    /* Unknown, not invented: the grid those samples used is unrecoverable. */
    expect(parsed.resolution).toBeNull();
    expect(parsed.intervals[0]?.unreadySamples).toBe(1);
    expect(parsed.intervals[0]?.reasons).toEqual([]);
    expect(describeServiceAvailability(parsed)).toContain('unrecorded resolution');
  });

  test('an exhausted observation window remains incomplete even with only ready samples', async () => {
    const observer = new ReleaseAvailabilityObserver(
      {
        probeId: 'public',
        sampleIntervalMs: 10,
        preWindowMs: 200,
        postWindowMs: 0,
        timeoutMs: 100,
        sample: async () => 'ready',
      },
      'disruptive',
    );
    await observer.start();
    expect(await observer.stop(true)).toMatchObject({
      status: 'incomplete',
      interruptionMs: null,
    });
  });

  test('measures the probe it actually ran', async () => {
    const observer = new ReleaseAvailabilityObserver(
      {
        probeId: 'public',
        sampleIntervalMs: 200,
        preWindowMs: 0,
        postWindowMs: 0,
        timeoutMs: 5_000,
        sample: async () => {
          // sleeps: a sample that takes time, so the resolver measures a window around it.
          await Bun.sleep(30);
          return 'ready';
        },
      },
      'zero-downtime',
    );
    await observer.start();
    const evidence = await observer.stop(true);
    if (evidence.status !== 'measured') throw new Error(evidence.status);
    if (!evidence.resolution) throw new Error('a live observer always records its grid');
    expect(evidence.resolution.sampleIntervalMs).toBe(200);
    /* The probe sleeps, so its duration is observed rather than assumed zero. */
    expect(evidence.resolution.slowestSampleMs).toBeGreaterThanOrEqual(30);
  });
});
