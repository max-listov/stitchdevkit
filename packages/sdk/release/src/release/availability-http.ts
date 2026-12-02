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
}

type Request = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Why each target is not ready, sampled in parallel; an empty list is a ready path.
 *
 * Uncached, without following redirects, each request bounded by its own deadline. A reason
 * names the target and the status, or the class of the transport failure, never a body.
 */
export async function sampleHttpTargets(
  targets: readonly HttpAvailabilityTarget[],
  options: { requestTimeoutMs?: number; signal?: AbortSignal; request?: Request } = {},
): Promise<string[]> {
  const timeoutMs = options.requestTimeoutMs ?? 700;
  const request = options.request ?? fetch;
  const failures = await Promise.all(
    targets.map(async (target): Promise<string | null> => {
      try {
        const response = await request(target.url, {
          cache: 'no-store',
          redirect: 'manual',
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
  request?: Request;
}): ReleaseAvailabilityPolicy {
  if (input.targets.length === 0)
    throw new Error('http-availability-without-targets: name at least one address');
  return {
    probeId: input.probeId,
    sampleIntervalMs: input.sampleIntervalMs,
    preWindowMs: input.preWindowMs,
    postWindowMs: input.postWindowMs,
    timeoutMs: input.timeoutMs,
    async sample(): Promise<ReleaseAvailabilityVerdict> {
      const failures = await sampleHttpTargets(input.targets, {
        ...(input.requestTimeoutMs === undefined
          ? {}
          : { requestTimeoutMs: input.requestTimeoutMs }),
        ...(input.request ? { request: input.request } : {}),
      });
      return failures.length === 0
        ? 'ready'
        : { status: 'unready', reason: failures.join('; ') };
    },
  };
}
