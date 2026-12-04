import { parseJsonOrNull } from '../../../src/json-text.ts';
import { NpmPublicationError, type NpmRegistryFetch } from './contracts.ts';

export const VERSION_DOC_MAX_BYTES = 4 * 1024 * 1024;
export const ATTEMPT_HTTP_TIMEOUT_MS = 45_000;

export function defaultFetch(): NpmRegistryFetch {
  return (url, init) => fetch(url, init);
}

export function combineSignals(
  outer: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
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

export function assertSameRegistryOriginUrl(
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
