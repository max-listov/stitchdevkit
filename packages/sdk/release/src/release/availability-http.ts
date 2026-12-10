import http from 'node:http';
import https from 'node:https';
import type { z } from 'zod';
import type {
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

/**
 * Why each target is not ready, sampled in parallel; an empty list is a ready path.
 *
 * Uncached, without following redirects, each request one attempt on a kept-alive connection and
 * bounded by its own deadline ({@link connectionKeepingRequest}). A reason names the target and the
 * status, or the class of the transport failure, never a body. There is no request of the caller's
 * to sample with: one that retries a reset, as `fetch` does, would count two attempts as one, and
 * what a target needs of a request is said by its `headers`.
 */
export async function sampleHttpTargets(
  targets: readonly HttpAvailabilityTarget[],
  options: { requestTimeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string[]> {
  processRequest ??= connectionKeepingRequest();
  return await sampleWith(processRequest, targets, options);
}

async function sampleWith(
  request: Request,
  targets: readonly HttpAvailabilityTarget[],
  options: { requestTimeoutMs?: number; signal?: AbortSignal },
): Promise<string[]> {
  const timeoutMs = options.requestTimeoutMs ?? 700;
  const failures = await Promise.all(
    targets.map(async (target): Promise<string | null> => {
      try {
        const response = await request(target.url, {
          headers: target.headers ?? {},
          signal: options.signal
            ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs),
        });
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
      } catch (error) {
        const code =
          error instanceof Error && 'code' in error && typeof error.code === 'string'
            ? ` (${error.code})`
            : '';
        return `${target.id}: ${error instanceof Error ? error.name : 'request failed'}${code}`;
      }
    }),
  );
  return failures.filter((failure) => failure !== null);
}

/**
 * The availability measurement of a release whose public path is a set of HTTP addresses.
 *
 * Five products wrote this sampler themselves, each a few dozen lines around `fetch`: the same
 * uncached request with a sub-second deadline, `ready` on the expected status, `unready` with the
 * target's name otherwise. A project names its addresses and windows; the engine samples them
 * before, during and after activation as it does any `ReleaseAvailabilityPolicy`.
 */
export function httpAvailabilityMeasurement(input: {
  probeId: string;
  targets: readonly HttpAvailabilityTarget[];
  sampleIntervalMs: number;
  preWindowMs: number;
  postWindowMs: number;
  timeoutMs: number;
  /** Each request's own deadline; 700 ms when not named, below the usual sample interval. */
  requestTimeoutMs?: number;
}): ReleaseAvailabilityPolicy {
  if (input.targets.length === 0)
    throw new Error('http-availability-without-targets: name at least one address');
  /* The measurement's own pool: its connections are the ones a reset between samples meets. */
  const request = connectionKeepingRequest();
  return {
    probeId: input.probeId,
    sampleIntervalMs: input.sampleIntervalMs,
    preWindowMs: input.preWindowMs,
    postWindowMs: input.postWindowMs,
    timeoutMs: input.timeoutMs,
    async sample(): Promise<ReleaseAvailabilityVerdict> {
      const failures = await sampleWith(request, input.targets, {
        ...(input.requestTimeoutMs === undefined
          ? {}
          : { requestTimeoutMs: input.requestTimeoutMs }),
      });
      return failures.length === 0
        ? 'ready'
        : { status: 'unready', reason: failures.join('; ') };
    },
  };
}
