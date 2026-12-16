import { describe, expect, test } from 'bun:test';
import { until } from '../../../../test/fixtures/until.ts';
import { ReleaseAvailabilityEvidenceSchema } from '../../src/release-availability.ts';
import { ReleaseAvailabilityObserver } from '../src/release/availability.ts';
import { httpAvailabilityMeasurement } from '../src/release/availability-http.ts';
import { describeServiceAvailability } from '../src/release/result.ts';

/*
 * A single-instance service paused while it restarted, and the traffic switch held its requests
 * until it came back. Every client was answered, some of them seconds late; the probe, whose
 * requests had a 2.5s deadline, aborted three of them and the release printed sixteen seconds of
 * interruption. A late ready answer is a slow sample, not an outage; a refused connection, a wrong
 * status or no answer within the bound still is one.
 */

/** A target that answers every request `delayMs` late, with `status`, and counts what it holds. */
function lateTarget(delayMs: number, status = 200) {
  let inFlight = 0;
  let mostAtOnce = 0;
  let requests = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch() {
      requests += 1;
      inFlight += 1;
      mostAtOnce = Math.max(mostAtOnce, inFlight);
      try {
        // sleeps: the subject — a service whose answer comes this late, after the probe's deadline.
        await Bun.sleep(delayMs);
        return new Response(status === 200 ? 'ok' : 'unavailable', { status });
      } finally {
        inFlight -= 1;
      }
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/health`,
    inFlight: () => inFlight,
    mostAtOnce: () => mostAtOnce,
    requests: () => requests,
    stop: () => server.stop(true),
  };
}

function measure(
  url: string,
  deadlines: { requestTimeoutMs: number; answerBoundMs?: number },
  sampleIntervalMs = 1_000,
) {
  return httpAvailabilityMeasurement({
    probeId: 'public-path',
    targets: [{ id: 'api', url }],
    sampleIntervalMs,
    preWindowMs: 0,
    postWindowMs: 0,
    timeoutMs: 60_000,
    ...deadlines,
  });
}

describe('an answer after the deadline', () => {
  test('is a slow ready sample with its answer time, and the release prints no interruption', async () => {
    const slow = lateTarget(4_000);
    try {
      const measurement = measure(slow.url, { requestTimeoutMs: 2_500 });
      const verdict = await measurement.sample();
      if (typeof verdict === 'string')
        throw new Error(`a late answer was a bare ${verdict}`);
      expect(verdict.status).toBe('ready');
      expect(verdict.slow?.deadlineMs).toBe(2_500);
      expect(verdict.slow?.answerMs).toBeGreaterThanOrEqual(4_000);

      const observer = new ReleaseAvailabilityObserver(measurement, 'zero-downtime');
      await observer.start();
      const evidence = await observer.stop(true);
      if (evidence.status !== 'measured') throw new Error(evidence.status);
      expect(evidence.intervals).toEqual([]);
      expect(evidence.interruptionMs).toBe(0);
      expect(evidence.unreadySamples).toBe(0);
      expect(evidence.slowAnswers?.samples).toBe(evidence.readySamples);
      expect(evidence.slowAnswers?.deadlineMs).toBe(2_500);
      expect(evidence.slowAnswers?.slowestAnswerMs).toBeGreaterThanOrEqual(4_000);
      /* The receipt a writer of this version writes is one the evidence schema reads. */
      expect(ReleaseAvailabilityEvidenceSchema.parse(evidence)).toEqual(evidence);

      const line = describeServiceAvailability(evidence);
      expect(line).not.toContain('interruption at most');
      expect(line).toContain('no interruption observed');
      expect(line).toMatch(
        /· \d+ slow answer\(s\), slowest \d+\.\ds over a 2\.5s deadline$/,
      );
    } finally {
      slow.stop();
    }
  });

  test('with a wrong status is still an outage', async () => {
    const failing = lateTarget(300, 503);
    try {
      const measurement = measure(failing.url, { requestTimeoutMs: 100 });
      expect(await measurement.sample()).toEqual({
        status: 'unready',
        reason: 'api: HTTP 503',
      });
    } finally {
      failing.stop();
    }
  });

  test('that never comes within the bound is an outage', async () => {
    const tooLate = lateTarget(1_000);
    try {
      const measurement = measure(tooLate.url, {
        requestTimeoutMs: 100,
        answerBoundMs: 300,
      });
      expect(await measurement.sample()).toEqual({
        status: 'unready',
        reason: 'api: no answer within 300ms (TimeoutError)',
      });
    } finally {
      tooLate.stop();
    }
  });

  test('may not be waited for less than the deadline', () => {
    expect(() =>
      measure('http://127.0.0.1:9/health', { requestTimeoutMs: 500, answerBoundMs: 100 }),
    ).toThrow('http-availability-bound-below-deadline');
  });
});

describe('a failure without an answer', () => {
  test('a refused connection is an outage', async () => {
    const closed = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(),
    });
    const url = `http://127.0.0.1:${closed.port}/health`;
    await closed.stop(true);
    const verdict = await measure(url, { requestTimeoutMs: 100 }).sample();
    if (typeof verdict === 'string') throw new Error(verdict);
    expect(verdict.status).toBe('unready');
    expect(verdict.reason).toContain('(ECONNREFUSED)');
  });

  test('an immediate 503 is an outage the summary still prints as an interruption', async () => {
    let failing = true;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('', { status: failing ? 503 : 200 }),
    });
    try {
      const measurement = measure(
        `http://127.0.0.1:${server.port}/health`,
        { requestTimeoutMs: 500 },
        20,
      );
      const observer = new ReleaseAvailabilityObserver(measurement, 'zero-downtime');
      await observer.start();
      failing = false;
      const evidence = await observer.stop(true);
      if (evidence.status !== 'measured') throw new Error(evidence.status);
      expect(evidence.intervals).toHaveLength(1);
      expect(evidence.intervals[0]?.reasons).toEqual(['api: HTTP 503']);
      expect(evidence.slowAnswers).toBeUndefined();
      expect(describeServiceAvailability(evidence)).toContain('interruption at most');
      expect(describeServiceAvailability(evidence)).not.toContain('slow answer');
    } finally {
      server.stop(true);
    }
  });
});

describe('the observer', () => {
  test('never overlaps samples and leaves no request in flight after stop', async () => {
    const slow = lateTarget(300);
    try {
      const observer = new ReleaseAvailabilityObserver(
        measure(slow.url, { requestTimeoutMs: 50, answerBoundMs: 2_000 }, 10),
        'zero-downtime',
      );
      await observer.start();
      /* Stop while the loop's own sample is waiting for its late answer. */
      await until(() => slow.requests() >= 2 && slow.inFlight() === 1);
      const evidence = await observer.stop(true);
      expect(slow.inFlight()).toBe(0);
      expect(slow.mostAtOnce()).toBe(1);
      if (evidence.status !== 'measured') throw new Error(evidence.status);
      /* The sample in flight at stop is recorded too: start's, the loop's and stop's own. */
      expect(evidence.sampleCount).toBeGreaterThanOrEqual(3);
      expect(evidence.slowAnswers?.samples).toBe(evidence.sampleCount);
      expect(evidence.intervals).toEqual([]);
    } finally {
      slow.stop();
    }
  });

  test('aborts a sample it stops waiting for, and the record says the observer failed', async () => {
    let aborted = 0;
    const observer = new ReleaseAvailabilityObserver(
      {
        probeId: 'public',
        sampleIntervalMs: 10,
        preWindowMs: 0,
        postWindowMs: 0,
        timeoutMs: 1_000,
        sampleTimeoutMs: 50,
        sample: (context) =>
          new Promise((_, reject) => {
            context?.signal?.addEventListener('abort', () => {
              aborted += 1;
              reject(context.signal?.reason);
            });
          }),
      },
      'zero-downtime',
    );
    await observer.start();
    const evidence = await observer.stop(true);
    if (evidence.status !== 'observer-failed') throw new Error(evidence.status);
    expect(evidence.reasons).toEqual(['availability sample timed out']);
    expect(aborted).toBe(evidence.sampleCount);
  });
});

describe('the summary', () => {
  const at = (second: number) =>
    new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
  const measured = {
    status: 'measured',
    targetBindingStrategy: 'zero-downtime',
    interruptionMs: 6_000,
    resolution: { sampleIntervalMs: 3_000, slowestSampleMs: 4_500 },
    coverage: { startedAt: at(0), finishedAt: at(30) },
    sampleCount: 6,
    readySamples: 5,
    unreadySamples: 1,
    slowAnswers: { samples: 3, slowestAnswerMs: 4_500, deadlineMs: 2_500 },
    intervals: [
      {
        startedAt: at(6),
        finishedAt: at(12),
        durationMs: 6_000,
        reasons: ['api: HTTP 502'],
        unreadySamples: 1,
      },
    ],
  };

  test('says an outage and slow answers apart when both happened', () => {
    expect(
      describeServiceAvailability(ReleaseAvailabilityEvidenceSchema.parse(measured)),
    ).toBe(
      '  service policy zero-downtime · interruption at most 6.000s across 1 outage(s) of 1 failed sample(s) on a 3.0s grid, 4.5s slowest probe · 3 slow answer(s), slowest 4.5s over a 2.5s deadline',
    );
  });

  test('reads a record without slow answers as before, and refuses more slow answers than ready ones', () => {
    const { slowAnswers: _, ...older } = measured;
    const parsed = ReleaseAvailabilityEvidenceSchema.parse(older);
    expect(parsed).not.toHaveProperty('slowAnswers');
    expect(describeServiceAvailability(parsed)).not.toContain('slow answer');
    expect(
      ReleaseAvailabilityEvidenceSchema.safeParse({
        ...measured,
        slowAnswers: { samples: 6, slowestAnswerMs: 4_500, deadlineMs: 2_500 },
      }).success,
    ).toBe(false);
  });
});
