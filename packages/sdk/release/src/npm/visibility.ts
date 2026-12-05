import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import {
  DEFAULT_NPM_VISIBILITY_POLL_INTERVAL_MS,
  DEFAULT_NPM_VISIBILITY_TIMEOUT_MS,
  NpmPublicationError,
  type NpmRegistryFetch,
  type NpmVisibilityResult,
  NpmVisibilityResultSchema,
  type TrustedNpmPackageSubject,
} from './contracts.ts';
import { parseRegistryOrigin, readSealedPackageArchive } from './package-archive.ts';
import {
  ATTEMPT_HTTP_TIMEOUT_MS,
  combineSignals,
  defaultFetch,
} from './registry-http.ts';
import { evaluateVisibilityTick } from './visibility-surfaces.ts';

const FAST_POLL_INTERVAL_MS = 2_000;
const FAST_POLL_WINDOW_MS = 30_000;
const PROGRESS_HEARTBEAT_MS = 15_000;

function resolvePollWaitMs(input: {
  readonly explicitPollIntervalMs: number | undefined;
  readonly elapsedMs: number;
  readonly remainingMs: number;
}): number {
  const intervalMs =
    input.explicitPollIntervalMs ??
    (input.elapsedMs < FAST_POLL_WINDOW_MS
      ? FAST_POLL_INTERVAL_MS
      : DEFAULT_NPM_VISIBILITY_POLL_INTERVAL_MS);
  return Math.min(intervalMs, input.remainingMs);
}

/**
 * Wait within one bounded ceiling until all three independent npm surfaces serve the exact
 * sealed candidate:
 *   1. `GET /<pkg>/<version>` and exact `dist.tarball` bytes;
 *   2. abbreviated packument `GET /<pkg>` (`versions[version].dist.integrity`);
 *   3. `GET /-/npm/v1/attestations/<pkg>@<version>` with exactly one valid SLSA v1 envelope.
 */
export async function waitForNpmVisibility(input: {
  readonly subject: TrustedNpmPackageSubject;
  readonly registry?: string;
  readonly allowLoopbackHttp?: boolean;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly signal?: AbortSignal;
  readonly fetch?: NpmRegistryFetch;
  readonly pause?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly onProgress?: (line: string) => void;
}): Promise<NpmVisibilityResult> {
  const archive = await readSealedPackageArchive(input.subject);
  const registryUrl = parseRegistryOrigin(
    input.registry,
    input.allowLoopbackHttp ?? false,
  );
  const timeoutMs = input.timeoutMs ?? DEFAULT_NPM_VISIBILITY_TIMEOUT_MS;
  const explicitPollIntervalMs = input.pollIntervalMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new NpmPublicationError(
      'invalid-configuration',
      `visibility timeoutMs must be a positive integer: ${timeoutMs}`,
    );
  }
  if (
    explicitPollIntervalMs !== undefined &&
    (!Number.isInteger(explicitPollIntervalMs) || explicitPollIntervalMs < 0)
  ) {
    throw new NpmPublicationError(
      'invalid-configuration',
      `visibility pollIntervalMs must be a non-negative integer: ${explicitPollIntervalMs}`,
    );
  }
  const fetchImpl = input.fetch ?? defaultFetch();
  const pauseImpl = input.pause ?? sleepAbortable;
  const now = input.now ?? (() => Date.now());
  const reportProgress =
    input.onProgress ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });
  const startedAt = now();
  const id = `${archive.subject.name}@${archive.subject.version}`;

  let attempts = 0;
  let acceptedByRegistry = false;
  let verifiedTarballUrl: string | null = null;
  let lastPendingReason = `visibility barrier for ${id} did not start`;
  let lastPendingCause: unknown;
  let lastProgressKey: string | null = null;
  let lastProgressElapsedMs: number | null = null;

  const visibilityTimeoutError = (elapsedMs: number): NpmPublicationError => {
    const summary = acceptedByRegistry
      ? `npm accepted ${id}, but did not expose it across all surfaces within ${timeoutMs} ms (${lastPendingReason}); re-run the release once the archive is served (elapsed ${elapsedMs} ms, ${attempts} attempt(s))`
      : `npm did not expose ${id} across all surfaces within ${timeoutMs} ms (${lastPendingReason}; elapsed ${elapsedMs} ms, ${attempts} attempt(s))`;
    return new NpmPublicationError('visibility-timeout', summary, {
      cause: lastPendingCause ?? new Error(lastPendingReason),
      details: {
        timeoutMs,
        elapsedMs,
        attempts,
        acceptedByRegistry,
        lastPendingReason,
      },
    });
  };

  for (;;) {
    if (input.signal?.aborted) {
      throw new NpmPublicationError('aborted', `visibility wait for ${id} aborted`, {
        cause: input.signal.reason,
      });
    }
    const elapsed = Math.max(0, now() - startedAt);
    const remaining = timeoutMs - elapsed;
    if (remaining <= 0) {
      throw visibilityTimeoutError(elapsed);
    }

    attempts += 1;
    const attemptSignal = combineSignals(
      input.signal,
      Math.min(ATTEMPT_HTTP_TIMEOUT_MS, remaining),
    );

    const outcome = await evaluateVisibilityTick({
      archive,
      registryUrl,
      fetchImpl,
      attemptSignal,
      outerSignal: input.signal,
      id,
      verifiedTarballUrl,
    });
    if (outcome.acceptedByRegistry) {
      acceptedByRegistry = true;
    }
    verifiedTarballUrl = outcome.verifiedTarballUrl;

    if (outcome.ready) {
      return NpmVisibilityResultSchema.parse({
        name: archive.subject.name,
        version: archive.subject.version,
        integrity: archive.integrity,
        tarballUrl: outcome.tarballUrl,
        attestationUrl: outcome.attestationUrl,
        attempts,
        elapsedMs: Math.max(0, now() - startedAt),
      });
    }

    lastPendingReason = outcome.reason;
    lastPendingCause = outcome.cause;

    const afterAttemptElapsed = Math.max(0, now() - startedAt);
    const afterAttemptRemaining = timeoutMs - afterAttemptElapsed;
    if (afterAttemptRemaining <= 0) {
      throw visibilityTimeoutError(afterAttemptElapsed);
    }

    const progressKey = outcome.pendingSurfaces.join(',');
    const shouldReport =
      lastProgressKey !== progressKey ||
      (lastProgressElapsedMs !== null &&
        afterAttemptElapsed - lastProgressElapsedMs >= PROGRESS_HEARTBEAT_MS);
    if (shouldReport) {
      lastProgressKey = progressKey;
      lastProgressElapsedMs = afterAttemptElapsed;
      reportProgress(
        `→ npm visibility waiting for ${id} (attempt ${attempts}, ${Math.round(afterAttemptElapsed / 1000)}s): pending [${outcome.pendingSurfaces.join(', ')}] — ${lastPendingReason}`,
      );
    }

    const waitMs = resolvePollWaitMs({
      explicitPollIntervalMs,
      elapsedMs: afterAttemptElapsed,
      remainingMs: afterAttemptRemaining,
    });
    try {
      await pauseImpl(waitMs, input.signal);
    } catch (cause) {
      if (input.signal?.aborted) {
        throw new NpmPublicationError('aborted', `visibility wait for ${id} aborted`, {
          cause,
        });
      }
      throw new NpmPublicationError(
        'visibility-timeout',
        `npm visibility wait interrupted for ${id}`,
        { cause },
      );
    }
  }
}
