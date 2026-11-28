/**
 * What a probe says about why an attempt failed.
 *
 * The engine reads the kind to decide whether to try again: only the two transient kinds are
 * retried, within the probe's declared `retry`. Any other thrown value — a plain `Error`, or a
 * class that merely shares this name — is recorded as `runtime` and ends the probe.
 */
export type ReleaseProbeFailureKind =
  | 'transient-transport'
  | 'transient-readiness'
  | 'semantic'
  | 'configuration'
  | 'runtime';

/**
 * The one failure the engine classifies. A project's own probe throws it through the factories
 * below, imported from `stitchdevkit/release`, so its runner holds the same class as the engine.
 */
export class ReleaseProbeFailure extends Error {
  readonly kind: ReleaseProbeFailureKind;
  readonly responseStatus: number | null;
  readonly retryAfterMs: number | null;

  constructor(
    kind: ReleaseProbeFailureKind,
    message: string,
    options?: ErrorOptions & { responseStatus?: number; retryAfterMs?: number },
  ) {
    super(message, options);
    this.name = 'ReleaseProbeFailure';
    this.kind = kind;
    this.responseStatus = options?.responseStatus ?? null;
    this.retryAfterMs = options?.retryAfterMs ?? null;
  }
}

/** The request did not complete: no answer, a refused or dropped connection, a body cut short. */
export function transientTransportFailure(input: {
  message: string;
  cause?: unknown;
  responseStatus?: number;
}): ReleaseProbeFailure {
  return new ReleaseProbeFailure('transient-transport', input.message, {
    ...(input.cause === undefined ? {} : { cause: input.cause }),
    ...(input.responseStatus === undefined
      ? {}
      : { responseStatus: input.responseStatus }),
  });
}

/**
 * The service answered that it is not ready yet. `retryAfterMs` can lengthen the next scheduled
 * delay while the probe's retry budget still allows it; it never adds an attempt.
 */
export function transientReadinessFailure(input: {
  message: string;
  responseStatus: number;
  retryAfterMs?: number;
}): ReleaseProbeFailure {
  return new ReleaseProbeFailure('transient-readiness', input.message, {
    responseStatus: input.responseStatus,
    ...(input.retryAfterMs === undefined ? {} : { retryAfterMs: input.retryAfterMs }),
  });
}

/** The service answered, and the answer is wrong: final, never retried. */
export function semanticProbeFailure(input: {
  message: string;
  responseStatus?: number;
  cause?: unknown;
}): ReleaseProbeFailure {
  return new ReleaseProbeFailure('semantic', input.message, {
    ...(input.cause === undefined ? {} : { cause: input.cause }),
    ...(input.responseStatus === undefined
      ? {}
      : { responseStatus: input.responseStatus }),
  });
}
