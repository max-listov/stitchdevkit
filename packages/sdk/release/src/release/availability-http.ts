import http from 'node:http';
import https from 'node:https';
import type { z } from 'zod';
import type {
  AvailabilitySlowAnswer,
  ReleaseAvailabilityPolicy,
  ReleaseAvailabilityVerdict,
} from '../../../src/release-availability.ts';

/** One address the public path depends on. */
export interface HttpAvailabilityTarget {
  /** Names the target in the reason of a failed sample. */
  id: string;
  url: string;
  /** The status a ready target answers with; 200 when not named. */
  status?: number;
  /** A body the target must answer with, as a schema of its JSON; without it the status alone decides. */
  body?: z.ZodType;
  /**
   * Headers every sample of this target sends, `Host` included: a local backend that routes by
   * name is sampled as the proxy in front of it asks it.
   */
  headers?: Readonly<Record<string, string>>;
}

type Request = (
  url: string,
  init: { signal: AbortSignal; headers: Readonly<Record<string, string>> },
) => Promise<Response>;

/** What of a body the sampler keeps to judge it; the rest is read and dropped, so the connection stays. */
const BODY_KEPT_BYTES = 1024 * 1024;
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * A request that holds its connections alive the way a browser or a proxy's upstream pool does, and
 * makes each sample exactly one attempt.
 *
 * Bun's `fetch` pools connections too, but a request that meets a pooled connection the server has
 * reset is sent again on a new one when its method is idempotent (Bun's fetch documentation:
 * "Bun only retries idempotent methods (GET, HEAD, PUT, DELETE, ...)"). A process that goes away
 * resetting its clients' connections was therefore sampled as ready, by the next process, while the
 * clients that met the reset saw a failure. `fetch` with `keepalive: false` would not retry, but it
 * would never hold a connection to be reset either. `node:http` with a keep-alive agent reports the
 * reset as the error it is (`ECONNRESET`), and the sampler counts it.
 *
 * Every body is read to its end, keeping at most {@link BODY_KEPT_BYTES}, so a connection returns to
 * the pool after every answer rather than being destroyed by a cancelled stream.
 */
function connectionKeepingRequest(): Request {
  const agents = {
    http: new http.Agent({ keepAlive: true }),
    https: new https.Agent({ keepAlive: true }),
  };
  return (url, init) =>
    new Promise<Response>((resolve, reject) => {
      const address = new URL(url);
      const secure = address.protocol === 'https:';
      const { signal } = init;
      const fail = (error: unknown) => reject(signal.aborted ? signal.reason : error);
      const request = (secure ? https : http).request(
        address,
        {
          method: 'GET',
          agent: secure ? agents.https : agents.http,
          headers: { 'cache-control': 'no-store', ...init.headers },
          signal,
        },
        (message) => {
          const chunks: Buffer[] = [];
          let kept = 0;
          message.on('data', (chunk: Buffer) => {
            if (kept >= BODY_KEPT_BYTES) return;
            chunks.push(chunk);
            kept += chunk.length;
          });
          message.on('error', fail);
          message.on('end', () => {
            try {
              const status = message.statusCode ?? 0;
              resolve(
                new Response(
                  NULL_BODY_STATUSES.has(status) ? null : Buffer.concat(chunks),
                  {
                    status,
                  },
                ),
              );
            } catch (error) {
              fail(error);
            }
          });
        },
      );
      request.on('error', fail);
      request.end();
    });
}

/** The request `sampleHttpTargets` uses outside a measurement: one pool for the process, as `fetch` has. */
let processRequest: Request | undefined;

/** A request's deadline when the caller names none, below the usual sample interval. */
const DEFAULT_REQUEST_TIMEOUT_MS = 700;

interface HttpSampleOptions {
  /** The deadline: an answer slower than this is slow. */
  requestTimeoutMs?: number;
  /** How long a request waits for its answer before the target counts as not answering; the deadline when not named. */
  answerBoundMs?: number;
  signal?: AbortSignal;
}

/**
 * Why each target is not ready, sampled in parallel; an empty list is a ready path.
 *
 * Uncached, without following redirects, each request one attempt on a kept-alive connection
 * ({@link connectionKeepingRequest}) that waits `answerBoundMs` for its answer, the deadline
 * `requestTimeoutMs` when not named; a ready answer after the deadline is not a failure. A reason
 * names the target and the status, or the class of the transport failure, never a body. There is no
 * request of the caller's to sample with: one that retries a reset, as `fetch` does, would count two
 * attempts as one, and what a target needs of a request is said by its `headers`.
 */
export async function sampleHttpTargets(
  targets: readonly HttpAvailabilityTarget[],
  options: HttpSampleOptions = {},
): Promise<string[]> {
  processRequest ??= connectionKeepingRequest();
  return (await sampleWith(processRequest, targets, options)).failures;
}

interface HttpSample {
  failures: string[];
  /** The slowest ready answer that missed the deadline, or `null` when every answer met it. */
  slow: AvailabilitySlowAnswer | null;
}

async function sampleWith(
  request: Request,
  targets: readonly HttpAvailabilityTarget[],
  options: HttpSampleOptions,
): Promise<HttpSample> {
  const deadlineMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const boundMs = options.answerBoundMs ?? deadlineMs;
  const outcomes = await Promise.all(
    targets.map((target) => sampleTarget(request, target, boundMs, options.signal)),
  );
  const failures: string[] = [];
  let slowestAnswerMs: number | null = null;
  for (const outcome of outcomes) {
    if (outcome.failure !== null) failures.push(outcome.failure);
    else if (
      outcome.answerMs > deadlineMs &&
      (slowestAnswerMs === null || outcome.answerMs > slowestAnswerMs)
    )
      slowestAnswerMs = outcome.answerMs;
  }
  return {
    failures,
    slow: slowestAnswerMs === null ? null : { answerMs: slowestAnswerMs, deadlineMs },
  };
}

/** One target's answer: the failure that names it, or the time its ready answer took. */
async function sampleTarget(
  request: Request,
  target: HttpAvailabilityTarget,
  boundMs: number,
  signal: AbortSignal | undefined,
): Promise<{ failure: string } | { failure: null; answerMs: number }> {
  const bound = AbortSignal.timeout(boundMs);
  const startedAt = performance.now();
  try {
    const response = await request(target.url, {
      headers: target.headers ?? {},
      signal: signal ? AbortSignal.any([signal, bound]) : bound,
    });
    const answerMs = Math.round(performance.now() - startedAt);
    const failure = await judgeAnswer(target, response);
    return failure === null ? { failure: null, answerMs } : { failure };
  } catch (error) {
    if (bound.aborted && !signal?.aborted)
      return { failure: `${target.id}: no answer within ${boundMs}ms (TimeoutError)` };
    const code =
      error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? ` (${error.code})`
        : '';
    return {
      failure: `${target.id}: ${error instanceof Error ? error.name : 'request failed'}${code}`,
    };
  }
}

/** Why an answer is not the one a ready target gives, or `null` when it is. */
async function judgeAnswer(
  target: HttpAvailabilityTarget,
  response: Response,
): Promise<string | null> {
  if (response.status !== (target.status ?? 200)) {
    await response.body?.cancel();
    return `${target.id}: HTTP ${response.status}`;
  }
  if (!target.body) {
    await response.body?.cancel();
    return null;
  }
  return target.body.safeParse(await response.json()).success
    ? null
    : `${target.id}: unexpected response body`;
}

/** How many sample intervals a request waits for its answer when the measurement names no bound. */
const ANSWER_BOUND_INTERVALS = 10;
/** What the observer allows past the answer bound for the sampler to turn its own abort into a verdict. */
const SAMPLE_SETTLE_MS = 1_000;

/**
 * How long a measurement's request waits for an answer: the declared `answerBoundMs`, or ten
 * sample intervals within the measurement's window, and never less than the deadline.
 */
function answerBoundOf(input: {
  sampleIntervalMs: number;
  timeoutMs: number;
  deadlineMs: number;
  answerBoundMs?: number;
}): number {
  if (input.answerBoundMs === undefined)
    return Math.max(
      input.deadlineMs,
      Math.min(input.timeoutMs, ANSWER_BOUND_INTERVALS * input.sampleIntervalMs),
    );
  if (input.answerBoundMs < input.deadlineMs)
    throw new Error(
      `http-availability-bound-below-deadline: answerBoundMs ${input.answerBoundMs} is shorter than requestTimeoutMs ${input.deadlineMs}`,
    );
  return input.answerBoundMs;
}

/**
 * The availability measurement of a release whose public path is a set of HTTP addresses.
 *
 * Five products wrote this sampler themselves, each a few dozen lines around `fetch`: the same
 * uncached request with a sub-second deadline, `ready` on the expected status, `unready` with the
 * target's name otherwise. A project names its addresses and windows; the engine samples them
 * before, during and after activation as it does any `ReleaseAvailabilityPolicy`.
 *
 * The deadline separates fast from slow, not up from down. A request that misses it keeps waiting,
 * up to the answer bound, and a ready answer in that time is a `ready` sample marked `slow` with the
 * time it took: a service whose requests wait in a traffic switch while its only instance restarts
 * answers every client late and fails none of them. A refused or reset connection, a wrong status or
 * body, or no answer within the bound is still a failure. The observer is told the bound
 * (`sampleTimeoutMs`), so a slow sample stretches the grid rather than becoming an observer error.
 */
export function httpAvailabilityMeasurement(input: {
  probeId: string;
  targets: readonly HttpAvailabilityTarget[];
  sampleIntervalMs: number;
  preWindowMs: number;
  postWindowMs: number;
  timeoutMs: number;
  /** Each request's deadline; 700 ms when not named. A ready answer after it is slow, not failed. */
  requestTimeoutMs?: number;
  /**
   * How long a request waits for its answer before the target counts as not answering: ten sample
   * intervals within `timeoutMs` when not named, and never less than `requestTimeoutMs`.
   */
  answerBoundMs?: number;
}): ReleaseAvailabilityPolicy {
  if (input.targets.length === 0)
    throw new Error('http-availability-without-targets: name at least one address');
  const deadlineMs = input.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const answerBoundMs = answerBoundOf({ ...input, deadlineMs });
  /* The measurement's own pool: its connections are the ones a reset between samples meets. */
  const request = connectionKeepingRequest();
  return {
    probeId: input.probeId,
    sampleIntervalMs: input.sampleIntervalMs,
    preWindowMs: input.preWindowMs,
    postWindowMs: input.postWindowMs,
    timeoutMs: input.timeoutMs,
    sampleTimeoutMs: answerBoundMs + SAMPLE_SETTLE_MS,
    async sample(context): Promise<ReleaseAvailabilityVerdict> {
      const { failures, slow } = await sampleWith(request, input.targets, {
        requestTimeoutMs: deadlineMs,
        answerBoundMs,
        ...(context?.signal === undefined ? {} : { signal: context.signal }),
      });
      if (failures.length > 0) return { status: 'unready', reason: failures.join('; ') };
      return slow === null ? 'ready' : { status: 'ready', slow };
    },
  };
}
