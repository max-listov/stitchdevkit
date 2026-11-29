import { z } from 'zod';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import {
  assertAttestationUrlMatches,
  DEFAULT_NPM_VISIBILITY_POLL_INTERVAL_MS,
  DEFAULT_NPM_VISIBILITY_TIMEOUT_MS,
  encodeRegistryPackageSegment,
  IN_TOTO_PAYLOAD_TYPE,
  NpmPublicationError,
  type NpmRegistryFetch,
  type NpmVisibilityResult,
  NpmVisibilityResultSchema,
  parseRegistryOrigin,
  type RegistryPackageInspection,
  RegistryPackageInspectionSchema,
  type ResolvedPackageArchive,
  readSealedPackageArchive,
  Sha512IntegritySchema,
  SLSA_PROVENANCE_PREDICATE_TYPE,
  type TrustedNpmPackageSubject,
} from './contracts.ts';

const VERSION_DOC_MAX_BYTES = 4 * 1024 * 1024;
/** Abbreviated packuments for packages with long histories exceed 1 MiB; bound at 16 MiB. */
const ABBREVIATED_PACKUMENT_MAX_BYTES = 16 * 1024 * 1024;
const ATTESTATIONS_MAX_BYTES = 4 * 1024 * 1024;
const ATTEMPT_HTTP_TIMEOUT_MS = 45_000;
const ABBREVIATED_PACKUMENT_ACCEPT = 'application/vnd.npm.install-v1+json';

const VersionDocumentSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  dist: z
    .object({
      tarball: z.url({ protocol: /^https?$/ }).optional(),
      integrity: z.string().min(1).optional(),
      attestations: z
        .object({
          url: z.url({ protocol: /^https?$/ }),
          provenance: z
            .object({
              predicateType: z.string().min(1),
            })
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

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

function defaultFetch(): NpmRegistryFetch {
  return (url, init) => fetch(url, init);
}

function combineSignals(outer: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const local = AbortSignal.timeout(timeoutMs);
  return outer ? AbortSignal.any([outer, local]) : local;
}

/** Read an HTTP response stream under a strict byte budget without buffering unbounded bodies. */
export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null && /^\d+$/.test(declaredLength.trim())) {
    const expected = Number(declaredLength.trim());
    if (expected > maxBytes) {
      // tolerates: stream cancel after rejecting oversized Content-Length header.
      await response.body?.cancel().catch(() => {});
      throw new NpmPublicationError(
        'registry-response-oversized',
        `${label} exceeded ${maxBytes} bytes (Content-Length: ${expected})`,
      );
    }
  }
  if (!response.body) {
    const raw = new Uint8Array(await response.arrayBuffer());
    if (raw.byteLength > maxBytes) {
      throw new NpmPublicationError(
        'registry-response-oversized',
        `${label} exceeded ${maxBytes} bytes`,
      );
    }
    return raw;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        throw new NpmPublicationError(
          'registry-response-oversized',
          `${label} exceeded ${maxBytes} bytes`,
        );
      }
      chunks.push(chunk.value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  } finally {
    // tolerates: stream reader cleanup after read completion or budget abort.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function fetchRegistryJson(input: {
  readonly url: string;
  readonly maxBytes: number;
  readonly accept?: string;
  readonly fetchImpl: NpmRegistryFetch;
  readonly signal: AbortSignal;
  readonly label: string;
}): Promise<{ status: number; data: unknown }> {
  const headers: Record<string, string> = {
    'cache-control': 'no-cache',
    ...(input.accept ? { accept: input.accept } : {}),
  };
  let response: Response;
  try {
    response = await input.fetchImpl(input.url, {
      method: 'GET',
      redirect: 'error',
      headers,
      signal: input.signal,
    });
  } catch (cause) {
    if (input.signal.aborted) {
      throw new NpmPublicationError('aborted', `${input.label} aborted`, { cause });
    }
    throw new NpmPublicationError(
      'registry-http-error',
      `${input.label} request failed`,
      {
        cause,
      },
    );
  }
  if (response.status === 404) {
    // tolerates: draining 404 body before returning absent status.
    await response.body?.cancel().catch(() => {});
    return { status: 404, data: null };
  }
  if (!response.ok) {
    // tolerates: draining non-OK response body before throwing HTTP refusal.
    await response.body?.cancel().catch(() => {});
    throw new NpmPublicationError(
      'registry-http-error',
      `${input.label} returned HTTP ${response.status}`,
      { details: { status: response.status, url: input.url } },
    );
  }
  const bytes = await readBoundedResponseBytes(response, input.maxBytes, input.label);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parsed = parseJsonOrNull(text);
  if (parsed === null) {
    throw new NpmPublicationError(
      'registry-identity-mismatch',
      `${input.label} did not return valid JSON`,
    );
  }
  return { status: response.status, data: parsed };
}

function assertSameRegistryOriginUrl(
  rawUrl: string,
  registryOrigin: string,
  label: string,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (cause) {
    throw new NpmPublicationError('registry-identity-mismatch', `invalid ${label} URL`, {
      cause,
    });
  }
  if (
    parsed.origin !== registryOrigin ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new NpmPublicationError(
      'registry-identity-mismatch',
      `${label} URL origin or components refused: ${parsed.origin}`,
    );
  }
  return parsed;
}

export async function inspectResolvedRegistryPackage(input: {
  readonly archive: ResolvedPackageArchive;
  readonly registryUrl: URL;
  readonly fetchImpl: NpmRegistryFetch;
  readonly signal: AbortSignal;
}): Promise<RegistryPackageInspection> {
  const { subject } = input.archive;
  const id = `${subject.name}@${subject.version}`;
  const segment = encodeRegistryPackageSegment(subject.name);
  const versionUrl = `${input.registryUrl.origin}/${segment}/${encodeURIComponent(subject.version)}`;

  const metaResponse = await fetchRegistryJson({
    url: versionUrl,
    maxBytes: VERSION_DOC_MAX_BYTES,
    fetchImpl: input.fetchImpl,
    signal: input.signal,
    label: `npm version document for ${id}`,
  });
  if (metaResponse.status === 404) {
    return RegistryPackageInspectionSchema.parse({
      status: 'missing',
      name: subject.name,
      version: subject.version,
      integrity: null,
      tarballUrl: null,
      detail: `${id} is not present in ${input.registryUrl.origin}`,
    });
  }

  const parsedMeta = VersionDocumentSchema.safeParse(metaResponse.data);
  if (!parsedMeta.success) {
    throw new NpmPublicationError(
      'registry-identity-mismatch',
      `npm version document for ${id} failed schema validation`,
      { cause: parsedMeta.error },
    );
  }
  const meta = parsedMeta.data;
  if (meta.name !== subject.name || meta.version !== subject.version) {
    throw new NpmPublicationError(
      'registry-identity-mismatch',
      `npm version document returned ${meta.name}@${meta.version} instead of ${id}`,
    );
  }
  const tarballRaw = meta.dist?.tarball;
  const integrityRaw = meta.dist?.integrity;
  if (!tarballRaw || !integrityRaw) {
    return RegistryPackageInspectionSchema.parse({
      status: 'metadata-only',
      name: subject.name,
      version: subject.version,
      integrity: null,
      tarballUrl: tarballRaw ?? null,
      detail: `${id} metadata lacks dist.tarball or dist.integrity`,
    });
  }
  const tarballUrl = assertSameRegistryOriginUrl(
    tarballRaw,
    input.registryUrl.origin,
    `tarball for ${id}`,
  );
  const parsedIntegrity = Sha512IntegritySchema.safeParse(integrityRaw);
  if (!parsedIntegrity.success) {
    return RegistryPackageInspectionSchema.parse({
      status: 'tarball-mismatch',
      name: subject.name,
      version: subject.version,
      integrity: null,
      tarballUrl: tarballUrl.href,
      detail: `${id} registry dist.integrity is not canonical sha512 SRI`,
    });
  }
  if (parsedIntegrity.data !== input.archive.integrity) {
    return RegistryPackageInspectionSchema.parse({
      status: 'tarball-mismatch',
      name: subject.name,
      version: subject.version,
      integrity: parsedIntegrity.data,
      tarballUrl: tarballUrl.href,
      detail: `${id} registry integrity differs from sealed candidate archive`,
    });
  }

  let archiveResponse: Response;
  try {
    archiveResponse = await input.fetchImpl(tarballUrl.href, {
      method: 'GET',
      redirect: 'error',
      headers: { 'cache-control': 'no-cache' },
      signal: input.signal,
    });
  } catch (cause) {
    if (input.signal.aborted) {
      throw new NpmPublicationError('aborted', `tarball download for ${id} aborted`, {
        cause,
      });
    }
    throw new NpmPublicationError(
      'registry-http-error',
      `tarball download for ${id} failed`,
      { cause },
    );
  }
  if (archiveResponse.status === 404) {
    // tolerates: draining 404 tarball body before reporting metadata-only state.
    await archiveResponse.body?.cancel().catch(() => {});
    return RegistryPackageInspectionSchema.parse({
      status: 'metadata-only',
      name: subject.name,
      version: subject.version,
      integrity: parsedIntegrity.data,
      tarballUrl: tarballUrl.href,
      detail: `${id} metadata exists but dist.tarball returned HTTP 404`,
    });
  }
  if (!archiveResponse.ok) {
    // tolerates: draining non-OK tarball body before reporting HTTP failure.
    await archiveResponse.body?.cancel().catch(() => {});
    throw new NpmPublicationError(
      'registry-http-error',
      `tarball download for ${id} returned HTTP ${archiveResponse.status}`,
      { details: { status: archiveResponse.status, url: tarballUrl.href } },
    );
  }

  let downloaded: Uint8Array;
  try {
    downloaded = await readBoundedResponseBytes(
      archiveResponse,
      input.archive.bytes,
      `tarball for ${id}`,
    );
  } catch (error) {
    if (
      error instanceof NpmPublicationError &&
      error.code === 'registry-response-oversized'
    ) {
      return RegistryPackageInspectionSchema.parse({
        status: 'tarball-mismatch',
        name: subject.name,
        version: subject.version,
        integrity: parsedIntegrity.data,
        tarballUrl: tarballUrl.href,
        detail: `${id} registry tarball is larger than sealed candidate (${input.archive.bytes} bytes)`,
      });
    }
    throw error;
  }

  if (
    downloaded.byteLength !== input.archive.bytes ||
    sha256Hex(downloaded) !== input.archive.sha256
  ) {
    return RegistryPackageInspectionSchema.parse({
      status: 'tarball-mismatch',
      name: subject.name,
      version: subject.version,
      integrity: parsedIntegrity.data,
      tarballUrl: tarballUrl.href,
      detail: `${id} registry tarball bytes differ from sealed candidate archive`,
    });
  }

  return RegistryPackageInspectionSchema.parse({
    status: 'verified',
    name: subject.name,
    version: subject.version,
    integrity: parsedIntegrity.data,
    tarballUrl: tarballUrl.href,
    detail: `${id} matches sealed candidate archive bytes and integrity`,
  });
}

/**
 * Inspect whether a sealed package version exists in npm and whether its served tarball
 * matches the candidate archive byte-for-byte.
 */
export async function inspectRegistryPackage(input: {
  readonly subject: TrustedNpmPackageSubject;
  readonly registry?: string;
  readonly allowLoopbackHttp?: boolean;
  readonly signal?: AbortSignal;
  readonly fetch?: NpmRegistryFetch;
}): Promise<RegistryPackageInspection> {
  const archive = await readSealedPackageArchive(input.subject);
  const registryUrl = parseRegistryOrigin(
    input.registry,
    input.allowLoopbackHttp ?? false,
  );
  const signal = combineSignals(input.signal, ATTEMPT_HTTP_TIMEOUT_MS);
  return await inspectResolvedRegistryPackage({
    archive,
    registryUrl,
    fetchImpl: input.fetch ?? defaultFetch(),
    signal,
  });
}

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
  let lastPendingReason = `visibility barrier for ${id} did not start`;
  let lastPendingCause: unknown;

  for (;;) {
    if (input.signal?.aborted) {
      throw new NpmPublicationError('aborted', `visibility wait for ${id} aborted`, {
        cause: input.signal.reason,
      });
    }
    const elapsed = Math.max(0, now() - startedAt);
    const remaining = timeoutMs - elapsed;
    if (remaining <= 0) {
      throw new NpmPublicationError(
        'visibility-timeout',
        `npm did not expose ${id} across all surfaces within ${timeoutMs} ms (${lastPendingReason})`,
        { cause: lastPendingCause ?? new Error(lastPendingReason) },
      );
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

    const afterAttemptRemaining = timeoutMs - Math.max(0, now() - startedAt);
    if (afterAttemptRemaining <= 0) {
      throw new NpmPublicationError(
        'visibility-timeout',
        `npm did not expose ${id} across all surfaces within ${timeoutMs} ms (${lastPendingReason})`,
        { cause: lastPendingCause ?? new Error(lastPendingReason) },
      );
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
