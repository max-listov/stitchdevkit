import { z } from 'zod';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import {
  DEFAULT_NPM_VISIBILITY_POLL_INTERVAL_MS,
  DEFAULT_NPM_VISIBILITY_TIMEOUT_MS,
  IN_TOTO_PAYLOAD_TYPE,
  NpmPublicationError,
  type NpmRegistryFetch,
  type NpmVisibilityResult,
  NpmVisibilityResultSchema,
  type ResolvedPackageArchive,
  SLSA_PROVENANCE_PREDICATE_TYPE,
  type TrustedNpmPackageSubject,
} from './contracts.ts';
import {
  assertAttestationUrlMatches,
  encodeRegistryPackageSegment,
  parseRegistryOrigin,
  readSealedPackageArchive,
} from './package-archive.ts';
import { inspectResolvedRegistryPackage } from './registry.ts';
import {
  ATTEMPT_HTTP_TIMEOUT_MS,
  combineSignals,
  defaultFetch,
  fetchRegistryJson,
} from './registry-http.ts';

/** Abbreviated packuments for packages with long histories exceed 1 MiB; bound at 16 MiB. */
const ABBREVIATED_PACKUMENT_MAX_BYTES = 16 * 1024 * 1024;
const ATTESTATIONS_MAX_BYTES = 4 * 1024 * 1024;
const ABBREVIATED_PACKUMENT_ACCEPT = 'application/vnd.npm.install-v1+json';

const AbbreviatedPackumentSchema = z.object({
  name: z.string().min(1),
  versions: z.record(
    z.string(),
    z.object({
      name: z.string().optional(),
      version: z.string().optional(),
      dist: z
        .object({
          integrity: z.string().optional(),
          tarball: z.string().optional(),
        })
        .optional(),
    }),
  ),
});

const AttestationBundleEnvelopeSchema = z.object({
  attestations: z.array(
    z.object({
      predicateType: z.string().min(1),
      bundle: z
        .object({
          dsseEnvelope: z
            .object({
              payloadType: z.string().min(1),
              payload: z.string().min(1),
              signatures: z.array(z.unknown()).min(1),
            })
            .optional(),
        })
        .optional(),
    }),
  ),
});

async function checkAbbreviatedPackument(input: {
  readonly archive: ResolvedPackageArchive;
  readonly registryUrl: URL;
  readonly fetchImpl: NpmRegistryFetch;
  readonly signal: AbortSignal;
}): Promise<{ ready: true } | { ready: false; reason: string }> {
  const { subject } = input.archive;
  const id = `${subject.name}@${subject.version}`;
  const url = `${input.registryUrl.origin}/${encodeRegistryPackageSegment(subject.name)}`;
  const result = await fetchRegistryJson({
    url,
    maxBytes: ABBREVIATED_PACKUMENT_MAX_BYTES,
    accept: ABBREVIATED_PACKUMENT_ACCEPT,
    fetchImpl: input.fetchImpl,
    signal: input.signal,
    label: `abbreviated packument for ${subject.name}`,
  });
  if (result.status === 404) {
    return {
      ready: false,
      reason: `abbreviated packument for ${subject.name} returned HTTP 404`,
    };
  }
  const parsed = AbbreviatedPackumentSchema.safeParse(result.data);
  if (!parsed.success || parsed.data.name !== subject.name) {
    return {
      ready: false,
      reason: `abbreviated packument for ${subject.name} failed validation`,
    };
  }
  const entry = parsed.data.versions[subject.version];
  if (!entry) {
    return {
      ready: false,
      reason: `abbreviated packument for ${subject.name} does not list ${subject.version} yet`,
    };
  }
  if (entry.dist?.integrity !== input.archive.integrity) {
    throw new NpmPublicationError(
      'registry-tarball-mismatch',
      `abbreviated packument integrity for ${id} differs from sealed candidate archive`,
    );
  }
  return { ready: true };
}

async function checkSlsaAttestationSurface(input: {
  readonly archive: ResolvedPackageArchive;
  readonly registryUrl: URL;
  readonly fetchImpl: NpmRegistryFetch;
  readonly signal: AbortSignal;
}): Promise<{ ready: true; attestationUrl: string } | { ready: false; reason: string }> {
  const { subject } = input.archive;
  const id = `${subject.name}@${subject.version}`;
  const rawUrl = `${input.registryUrl.origin}/-/npm/v1/attestations/${encodeRegistryPackageSegment(subject.name)}@${encodeURIComponent(subject.version)}`;
  const attestationUrl = assertAttestationUrlMatches(
    rawUrl,
    input.registryUrl.origin,
    subject.name,
    subject.version,
  );
  const result = await fetchRegistryJson({
    url: attestationUrl.href,
    maxBytes: ATTESTATIONS_MAX_BYTES,
    fetchImpl: input.fetchImpl,
    signal: input.signal,
    label: `npm attestations for ${id}`,
  });
  if (result.status === 404) {
    return { ready: false, reason: `attestations endpoint for ${id} returned HTTP 404` };
  }
  const parsed = AttestationBundleEnvelopeSchema.safeParse(result.data);
  if (!parsed.success) {
    return { ready: false, reason: `attestations response for ${id} is incomplete` };
  }
  const slsaEntries = parsed.data.attestations.filter(
    (entry) =>
      entry.predicateType === SLSA_PROVENANCE_PREDICATE_TYPE &&
      entry.bundle?.dsseEnvelope?.payloadType === IN_TOTO_PAYLOAD_TYPE &&
      entry.bundle.dsseEnvelope.payload.length > 0 &&
      entry.bundle.dsseEnvelope.signatures.length >= 1,
  );
  if (slsaEntries.length === 0) {
    return {
      ready: false,
      reason: `attestations endpoint for ${id} does not serve SLSA provenance v1 yet`,
    };
  }
  if (slsaEntries.length !== 1) {
    throw new NpmPublicationError(
      'provenance-mismatch',
      `expected exactly one SLSA provenance statement for ${id}, observed ${slsaEntries.length}`,
    );
  }
  return { ready: true, attestationUrl: attestationUrl.href };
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
}): Promise<NpmVisibilityResult> {
  const archive = await readSealedPackageArchive(input.subject);
  const registryUrl = parseRegistryOrigin(
    input.registry,
    input.allowLoopbackHttp ?? false,
  );
  const timeoutMs = input.timeoutMs ?? DEFAULT_NPM_VISIBILITY_TIMEOUT_MS;
  const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_NPM_VISIBILITY_POLL_INTERVAL_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new NpmPublicationError(
      'invalid-configuration',
      `visibility timeoutMs must be a positive integer: ${timeoutMs}`,
    );
  }
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 0) {
    throw new NpmPublicationError(
      'invalid-configuration',
      `visibility pollIntervalMs must be a non-negative integer: ${pollIntervalMs}`,
    );
  }
  const fetchImpl = input.fetch ?? defaultFetch();
  const pauseImpl = input.pause ?? sleepAbortable;
  const now = input.now ?? (() => Date.now());
  const startedAt = now();
  const id = `${archive.subject.name}@${archive.subject.version}`;

  let attempts = 0;
  let acceptedByRegistry = false;
  let lastPendingReason = `visibility barrier for ${id} did not start`;
  let lastPendingCause: unknown;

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

    try {
      const inspection = await inspectResolvedRegistryPackage({
        archive,
        registryUrl,
        fetchImpl,
        signal: attemptSignal,
      });
      if (inspection.status === 'tarball-mismatch') {
        throw new NpmPublicationError('registry-tarball-mismatch', inspection.detail);
      }
      if (inspection.status === 'metadata-only' || inspection.status === 'verified') {
        acceptedByRegistry = true;
      }
      if (inspection.status !== 'verified' || inspection.tarballUrl === null) {
        lastPendingReason = inspection.detail;
        lastPendingCause = undefined;
      } else {
        const packument = await checkAbbreviatedPackument({
          archive,
          registryUrl,
          fetchImpl,
          signal: attemptSignal,
        });
        if (!packument.ready) {
          lastPendingReason = packument.reason;
          lastPendingCause = undefined;
        } else {
          const attestation = await checkSlsaAttestationSurface({
            archive,
            registryUrl,
            fetchImpl,
            signal: attemptSignal,
          });
          if (!attestation.ready) {
            lastPendingReason = attestation.reason;
            lastPendingCause = undefined;
          } else {
            return NpmVisibilityResultSchema.parse({
              name: archive.subject.name,
              version: archive.subject.version,
              integrity: archive.integrity,
              tarballUrl: inspection.tarballUrl,
              attestationUrl: attestation.attestationUrl,
              attempts,
              elapsedMs: Math.max(0, now() - startedAt),
            });
          }
        }
      }
    } catch (error) {
      if (input.signal?.aborted) {
        throw new NpmPublicationError('aborted', `visibility wait for ${id} aborted`, {
          cause: input.signal.reason ?? error,
        });
      }
      const isTransientRegistryError =
        error instanceof NpmPublicationError &&
        (error.code === 'registry-http-error' || error.code === 'aborted');
      if (!isTransientRegistryError) {
        throw error;
      }
      lastPendingReason = error.message;
      lastPendingCause = error;
    }

    const afterAttemptElapsed = Math.max(0, now() - startedAt);
    const afterAttemptRemaining = timeoutMs - afterAttemptElapsed;
    if (afterAttemptRemaining <= 0) {
      throw visibilityTimeoutError(afterAttemptElapsed);
    }
    const waitMs = Math.min(pollIntervalMs, afterAttemptRemaining);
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
        `npm visibility wait interrupted for ${id} (${lastPendingReason})`,
        { cause },
      );
    }
  }
}
