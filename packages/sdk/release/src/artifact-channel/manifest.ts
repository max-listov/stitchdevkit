import { type CliBuildManifest, CliBuildManifestSchema } from 'stitchkit/cli';
import { combineTimeoutSignal, raceWithAbortSignal } from './abort.ts';

const DEFAULT_MANIFEST_TIMEOUT_MS = 15_000;

/** Options for reading a published CLI/MCP artifact manifest. */
export interface ReadPublishedArtifactOptions {
  readonly expectedName?: string;
  readonly label?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly unpublished503BodyIncludes?: string;
  readonly fetch?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
}

function errorSummary(cause: unknown): string {
  if (cause instanceof Error) return `${cause.name}: ${cause.message}`;
  return String(cause);
}

/**
 * Fetch and validate the published manifest at `manifestUrl` using `CliBuildManifestSchema`
 * from `stitchkit/cli`. Returns `null` when the channel is unpublished: `404`, or a `503` whose
 * body holds the declared `unpublished503BodyIncludes`. A `503` without that declaration is an
 * outage, not an empty channel, and is refused like any other error.
 */
export async function readPublishedArtifact(
  manifestUrl: string,
  options?: ReadPublishedArtifactOptions,
): Promise<CliBuildManifest | null> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_MANIFEST_TIMEOUT_MS;
  const fetchImpl = options?.fetch ?? fetch;
  const prefix = options?.label ? `${options.label}: ` : '';
  const signal = combineTimeoutSignal(timeoutMs, options?.signal);

  let response: Response;
  try {
    response = await fetchImpl(manifestUrl, { method: 'GET', signal });
  } catch (cause) {
    throw new Error(
      `${prefix}failed to fetch manifest ${manifestUrl}: ${errorSummary(cause)}`,
      { cause },
    );
  }

  if (response.status === 404) {
    // tolerates: draining an unused 404 body is best-effort cleanup when treating the channel as unpublished.
    await response.body?.cancel().catch(() => undefined);
    return null;
  }

  if (response.status === 503 && options?.unpublished503BodyIncludes !== undefined) {
    let bodyText: string;
    try {
      bodyText = await raceWithAbortSignal(response.text(), signal);
    } catch (cause) {
      throw new Error(
        `${prefix}failed to read manifest ${manifestUrl}: ${errorSummary(cause)}`,
        { cause },
      );
    }
    if (bodyText.includes(options.unpublished503BodyIncludes)) {
      return null;
    }
    throw new Error(`${prefix}manifest unavailable: HTTP 503 ${manifestUrl}`);
  }

  if (!response.ok) {
    // tolerates: draining an unused non-2xx body is best-effort cleanup before throwing the HTTP status error.
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `${prefix}manifest unavailable: HTTP ${response.status} ${manifestUrl}`,
    );
  }

  let bodyText: string;
  try {
    bodyText = await raceWithAbortSignal(response.text(), signal);
  } catch (cause) {
    throw new Error(
      `${prefix}failed to read manifest ${manifestUrl}: ${errorSummary(cause)}`,
      { cause },
    );
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(bodyText);
  } catch (cause) {
    throw new Error(
      `${prefix}invalid manifest JSON from ${manifestUrl}: ${errorSummary(cause)}`,
      { cause },
    );
  }

  let manifest: CliBuildManifest;
  try {
    manifest = CliBuildManifestSchema.parse(rawJson);
  } catch (cause) {
    throw new Error(
      `${prefix}invalid manifest from ${manifestUrl}: ${errorSummary(cause)}`,
      { cause },
    );
  }

  if (options?.expectedName !== undefined && manifest.name !== options.expectedName) {
    throw new Error(
      `${prefix}manifest artifact name mismatch: expected ${options.expectedName}, received ${manifest.name}`,
    );
  }

  return manifest;
}
