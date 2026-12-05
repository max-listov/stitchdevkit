import { NodeUpdateRefusal } from './refusal.ts';

const MAX_REDIRECTS = 5;

function isLoopbackHost(hostname: string): boolean {
  return ['127.0.0.1', '[::1]', 'localhost'].includes(hostname);
}

/**
 * Refuse credential-bearing or non-HTTPS URLs (except explicit loopback HTTP in tests).
 */
export function assertAllowedFetchUrl(url: URL, allowLoopbackHttp: boolean): URL {
  if (url.username || url.password) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'unsafe-url',
      cause: new Error(`refusing URL with credentials: ${url.origin}${url.pathname}`),
    });
  }
  if (url.protocol === 'https:') return url;
  if (allowLoopbackHttp && url.protocol === 'http:' && isLoopbackHost(url.hostname)) {
    return url;
  }
  throw new NodeUpdateRefusal('source-verification', {
    qualifier: 'insecure-transport',
    cause: new Error(`refusing non-HTTPS release URL: ${url.href}`),
  });
}

/**
 * Fetch a bounded HTTPS payload following up to `MAX_REDIRECTS` safe hops.
 */
export async function fetchBoundedWithRedirects(input: {
  url: URL;
  maxBytes: number;
  allowLoopbackHttp: boolean;
  accept?: string;
  /** Optional bearer token sent only to the initial origin, never forwarded across cross-origin redirects. */
  sameOriginBearerToken?: string;
  signal: AbortSignal;
}): Promise<Uint8Array> {
  let current = assertAllowedFetchUrl(input.url, input.allowLoopbackHttp);
  const initialOrigin = current.origin;
  let response: Response | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const sendToken =
      input.sameOriginBearerToken !== undefined && current.origin === initialOrigin;
    try {
      response = await fetch(current, {
        signal: input.signal,
        redirect: 'manual',
        headers: {
          'User-Agent': 'stitchdevkit-node-update',
          ...(input.accept ? { Accept: input.accept } : {}),
          ...(sendToken
            ? { Authorization: `Bearer ${input.sameOriginBearerToken}` }
            : {}),
        },
      });
    } catch (error) {
      if (input.signal.aborted) throw error;
      throw new NodeUpdateRefusal('source-read-failed', { cause: error });
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || hop === MAX_REDIRECTS) {
        throw new NodeUpdateRefusal('source-read-failed', {
          cause: new Error(`redirect refused or limit exceeded for ${current.href}`),
        });
      }
      current = assertAllowedFetchUrl(
        new URL(location, current),
        input.allowLoopbackHttp && current.protocol === 'http:',
      );
      continue;
    }
    break;
  }
  if (!response) throw new NodeUpdateRefusal('source-read-failed');
  if (response.status === 404) {
    await response.body?.cancel();
    throw new NodeUpdateRefusal('source-missing', {
      cause: new Error(`${current.href} answered 404`),
    });
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new NodeUpdateRefusal('source-read-failed', {
      cause: new Error(`${current.href} answered ${response.status}`),
    });
  }
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (declared > input.maxBytes) {
    await response.body.cancel();
    throw new NodeUpdateRefusal('transfer-budget-exceeded');
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    input.signal.throwIfAborted();
    bytes += chunk.byteLength;
    if (bytes > input.maxBytes) {
      await response.body.cancel();
      throw new NodeUpdateRefusal('transfer-budget-exceeded');
    }
    chunks.push(chunk);
  }
  const combined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}
