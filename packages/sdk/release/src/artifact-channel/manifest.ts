import {
  type CliBuildManifest,
  CliBuildManifestSchema,
  type CliTrustRoot,
  CliTrustRootSchema,
  verifyCliManifest,
} from 'stitchkit/cli';
import { isCliDistributionUnpublishedResponse } from 'stitchkit/cli/publish';
import { combineTimeoutSignal, raceWithAbortSignal } from './abort.ts';
import type { ArtifactUnpublishedStateInput } from './contract.ts';

const DEFAULT_MANIFEST_TIMEOUT_MS = 15_000;
/** Upper bound on manifest HTTP response size, matching `stitchkit/cli/publish`. */
export const MAX_ARTIFACT_MANIFEST_BYTES = 256 * 1024;

/** Options for reading a published CLI/MCP artifact manifest. */
export interface ReadPublishedArtifactOptions {
  readonly expectedName?: string;
  readonly label?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly unpublishedState?: ArtifactUnpublishedStateInput;
  readonly requireSignature?: boolean;
  readonly trust?: CliTrustRoot;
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
 * Read a response body as UTF-8 text within a finite byte budget, cancelling the stream
 * immediately if the payload exceeds `maxBytes` or the signal aborts.
 */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await raceWithAbortSignal(reader.read(), signal);
      if (next.done) break;
      if (next.value && next.value.byteLength > 0) {
        totalBytes += next.value.byteLength;
        if (totalBytes > maxBytes) {
          throw new Error(`response body exceeds ${maxBytes} byte limit`);
        }
        chunks.push(next.value);
      }
    }
  } finally {
    // tolerates: stream reader may already be closed or errored after bounded read completes or aborts.
    await reader.cancel().catch(() => undefined);
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(combined);
}

/** Result of checking whether a manifest HTTP response matches an unpublished-channel rule. */
export type UnpublishedResponseMatch =
  | { readonly matched: true }
  | { readonly matched: false; readonly bodyText?: string };

/**
 * Evaluate a manifest HTTP response against a declared `unpublishedState` matcher.
 *
 * The `'stitchkit-cli-distribution'` preset delegates directly to
 * `isCliDistributionUnpublishedResponse` from `stitchkit/cli/publish` (status `503` and
 * `x-stitchkit-cli-distribution-state: unpublished`, without consuming `response.body`),
 * rejecting fault `503` responses (`unavailable`), proxy errors and `404`s fail-closed.
 * Explicit `{ status, bodyIncludes }` matchers read the body only on exact status equality.
 */
export async function matchArtifactUnpublishedResponse(
  response: Response,
  unpublishedState: ArtifactUnpublishedStateInput | undefined,
  signal: AbortSignal,
): Promise<UnpublishedResponseMatch> {
  if (unpublishedState === undefined) {
    return { matched: false };
  }
  if (unpublishedState === 'stitchkit-cli-distribution') {
    if (isCliDistributionUnpublishedResponse(response)) {
      // tolerates: draining an unused unpublished-channel body is best-effort cleanup.
      await response.body?.cancel().catch(() => undefined);
      return { matched: true };
    }
    return { matched: false };
  }
  if (response.status !== unpublishedState.status) {
    return { matched: false };
  }
  const bodyText = await readBoundedResponseText(
    response,
    MAX_ARTIFACT_MANIFEST_BYTES,
    signal,
  );
  if (bodyText.includes(unpublishedState.bodyIncludes)) {
    return { matched: true };
  }
  return { matched: false, bodyText };
}

/**
 * Verify manifest signature presence and cryptographic trust strictly (`verdict === 'valid'`).
 * Never uses `cliSignatureAccepted` so an empty trust root cannot pass fail-open.
 */
export function artifactSignatureProblems(
  manifest: CliBuildManifest,
  options: {
    readonly requireSignature?: boolean;
    readonly trust?: CliTrustRoot;
  },
): string[] {
  if (options.requireSignature === false) {
    if (options.trust !== undefined) {
      return ['trust cannot be provided when requireSignature is false'];
    }
    return [];
  }
  if (manifest.signature === undefined) {
    return ['manifest has no signature'];
  }
  if (options.trust !== undefined) {
    const parsedTrust = CliTrustRootSchema.safeParse(options.trust);
    if (!parsedTrust.success) {
      const detail = parsedTrust.error.issues.map((issue) => issue.message).join('; ');
      return [`invalid trust root: ${detail}`];
    }
    const verdict = verifyCliManifest(manifest, manifest.signature, parsedTrust.data);
    if (verdict !== 'valid') {
      return [`manifest signature rejected (${verdict})`];
    }
  }
  return [];
}

/**
 * Parse a bounded manifest JSON string and enforce `CliBuildManifestSchema`, `expectedName`,
 * `requireSignature`, and cryptographic `trust` (`verifyCliManifest === 'valid'`).
 *
 * Shared by live HTTP reads (`readPublishedArtifact`) and offline relocated-manifest reads
 * during retired-deployment handoff so both paths enforce identical validation and trust rules.
 */
export function parseAndVerifyPublishedArtifactJson(
  bodyText: string,
  sourceLabel: string,
  options?: Pick<
    ReadPublishedArtifactOptions,
    'expectedName' | 'label' | 'requireSignature' | 'trust'
  >,
): CliBuildManifest {
  const prefix = options?.label ? `${options.label}: ` : '';
  if (options?.requireSignature === false && options?.trust !== undefined) {
    throw new Error(`${prefix}trust cannot be provided when requireSignature is false`);
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(bodyText);
  } catch (cause) {
    throw new Error(
      `${prefix}invalid manifest JSON from ${sourceLabel}: ${errorSummary(cause)}`,
      { cause },
    );
  }

  let manifest: CliBuildManifest;
  try {
    manifest = CliBuildManifestSchema.parse(rawJson);
  } catch (cause) {
    throw new Error(
      `${prefix}invalid manifest from ${sourceLabel}: ${errorSummary(cause)}`,
      { cause },
    );
  }

  if (options?.expectedName !== undefined && manifest.name !== options.expectedName) {
    throw new Error(
      `${prefix}manifest artifact name mismatch: expected ${options.expectedName}, received ${manifest.name}`,
    );
  }

  if (options?.requireSignature !== undefined || options?.trust !== undefined) {
    const signatureProblems = artifactSignatureProblems(manifest, {
      ...(options.requireSignature !== undefined
        ? { requireSignature: options.requireSignature }
        : {}),
      ...(options.trust !== undefined ? { trust: options.trust } : {}),
    });
    if (signatureProblems.length > 0) {
      throw new Error(`${prefix}${signatureProblems.join('; ')}`);
    }
  }

  return manifest;
}

/**
 * Fetch and validate the published manifest at `manifestUrl` using `CliBuildManifestSchema`
 * from `stitchkit/cli`.
 *
 * When `unpublishedState` is omitted, HTTP `404` returns `null` (empty channel) and any
 * other non-2xx status (including `503`) throws. When `unpublishedState` is declared
 * (`'stitchkit-cli-distribution'` via `isCliDistributionUnpublishedResponse`, or an explicit
 * `{ status, bodyIncludes }` rule), ONLY a matching response returns `null`, and any other
 * status (including `404` or a fault `503`) throws.
 */
export async function readPublishedArtifact(
  manifestUrl: string,
  options?: ReadPublishedArtifactOptions,
): Promise<CliBuildManifest | null> {
  if (options?.requireSignature === false && options?.trust !== undefined) {
    throw new Error(
      `${options?.label ? `${options.label}: ` : ''}trust cannot be provided when requireSignature is false`,
    );
  }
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

  let preReadBodyText: string | undefined;
  if (options?.unpublishedState !== undefined) {
    let unpublishedMatch: UnpublishedResponseMatch;
    try {
      unpublishedMatch = await matchArtifactUnpublishedResponse(
        response,
        options.unpublishedState,
        signal,
      );
    } catch (cause) {
      throw new Error(
        `${prefix}failed to read manifest ${manifestUrl}: ${errorSummary(cause)}`,
        { cause },
      );
    }
    if (unpublishedMatch.matched) {
      return null;
    }
    preReadBodyText = unpublishedMatch.bodyText;
  } else if (response.status === 404) {
    // tolerates: draining an unused 404 body is best-effort cleanup when treating the channel as unpublished.
    await response.body?.cancel().catch(() => undefined);
    return null;
  }

  if (!response.ok) {
    if (preReadBodyText === undefined) {
      // tolerates: draining an unused non-2xx body is best-effort cleanup before throwing the HTTP status error.
      await response.body?.cancel().catch(() => undefined);
    }
    throw new Error(
      `${prefix}manifest unavailable: HTTP ${response.status} ${manifestUrl}`,
    );
  }

  let bodyText: string;
  if (preReadBodyText !== undefined) {
    bodyText = preReadBodyText;
  } else {
    try {
      bodyText = await readBoundedResponseText(
        response,
        MAX_ARTIFACT_MANIFEST_BYTES,
        signal,
      );
    } catch (cause) {
      throw new Error(
        `${prefix}failed to read manifest ${manifestUrl}: ${errorSummary(cause)}`,
        { cause },
      );
    }
  }

  return parseAndVerifyPublishedArtifactJson(bodyText, manifestUrl, options);
}
