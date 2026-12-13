import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { readBoundedBody } from 'stitchkit/http';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import { combineTimeoutSignal } from '../artifact-channel/abort.ts';
import { fetchProbeResponse } from '../probes/http-response.ts';
import type { SiteObservation } from './contract.ts';
import { SiteRefusal, type SiteScope } from './scope.ts';

const REDIRECT = new Set([301, 302, 303, 307, 308]);

function unpack(
  bytes: Uint8Array,
  encoding: string | null,
  maxOutputLength: number,
): Uint8Array {
  try {
    switch (encoding?.trim().toLowerCase()) {
      case undefined:
      case 'identity':
        return bytes;
      case 'gzip':
        return gunzipSync(bytes, { maxOutputLength });
      case 'deflate':
        return inflateSync(bytes, { maxOutputLength });
      case 'br':
        return brotliDecompressSync(bytes, { maxOutputLength });
      default:
        throw new SiteRefusal('encoding-unsupported');
    }
  } catch (cause) {
    if (cause instanceof SiteRefusal) throw cause;
    throw new SiteRefusal(
      errnoCodeOf(cause) === 'ERR_BUFFER_TOO_LARGE'
        ? 'response-too-large'
        : 'decompression-failed',
      undefined,
      cause,
    );
  }
}

export function siteText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new SiteRefusal('invalid-utf8', undefined, cause);
  }
}

/** Throttle actual request starts, including metadata, redirects and the closing stability reads. */
export class SiteReader {
  private nextStart = 0;
  private readonly until: number;
  readonly signal: AbortSignal;

  constructor(
    readonly scope: SiteScope,
    readonly cancellation: AbortSignal,
  ) {
    const { timeoutMs } = scope.profile.limits;
    this.until = performance.now() + timeoutMs;
    this.signal = combineTimeoutSignal(timeoutMs, cancellation);
  }

  check() {
    if (this.cancellation.aborted) throw new SiteRefusal('cancelled');
    if (this.signal.aborted || performance.now() >= this.until)
      throw new SiteRefusal('time-limit');
  }

  private async throttle() {
    for (;;) {
      this.check();
      const now = performance.now();
      if (now >= this.nextStart) {
        this.nextStart = now + 1000 / this.scope.profile.limits.requestsPerSecond;
        return;
      }
      await sleepAbortable(Math.ceil(this.nextStart - now), this.signal);
    }
  }

  private async request(url: URL, hops: SiteObservation[]) {
    const { limits, robots } = this.scope.profile;
    const route = this.scope.route(url);
    const key = sha256Hex(url.href);
    this.scope.countTarget(key);
    const local = 'target' in route ? route.target : 'http://127.0.0.1';
    // Never use new URL(pathname, local). A path beginning with // is data here, not another host.
    const requestUrl = local + url.pathname + url.search;
    const options = {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      keepalive: false,
      decompress: false,
      proxy: false,
      verbose: false,
      headers: {
        Host: url.host,
        'User-Agent': robots.agent,
        'Accept-Encoding': 'gzip, br, deflate',
      },
      ...('unix' in route ? { unix: route.unix } : {}),
      ...(local.startsWith('https:') ? { tls: { serverName: url.hostname } } : {}),
    } satisfies BunFetchRequestInit;
    await this.throttle();
    const signal = combineTimeoutSignal(limits.requestTimeoutMs, this.signal);
    const start = performance.now();
    try {
      const response = await fetchProbeResponse(requestUrl, options, signal);
      const ttfbMs = performance.now() - start;
      const hop: SiteObservation = {
        url: key,
        status: response.status,
        location: null,
        ttfbMs,
        wireBytes: null,
      };
      hops.push(hop);
      const location = response.headers.get('location');
      const redirect = REDIRECT.has(response.status);
      if (redirect || location !== null) {
        await response.body?.cancel();
        if (location === null) throw new SiteRefusal('location-missing');
        // Fetch joins repeated Location fields. An ambiguous value is never followed.
        if (location.includes(',')) throw new SiteRefusal('location-ambiguous');
        const next = this.scope.url(location, url);
        hop.location = sha256Hex(next.href);
        if (!redirect) throw new SiteRefusal('location-unexpected');
        return { next };
      }
      const raw = await readBoundedBody(response.body, {
        maxBytes: limits.maxBytes,
        signal,
        limitError: () => new SiteRefusal('response-too-large'),
      });
      hop.wireBytes = raw.length;
      const bytes = unpack(
        raw,
        response.headers.get('content-encoding'),
        limits.maxBytes,
      );
      if (signal.aborted || performance.now() - start > limits.requestTimeoutMs)
        throw new SiteRefusal('request-timeout');
      return {
        bytes,
        wireBytes: raw.length,
        headers: response.headers,
        status: response.status,
        ttfbMs,
      };
    } catch (cause) {
      this.check();
      if (cause instanceof SiteRefusal) throw cause;
      throw new SiteRefusal(
        signal.aborted ? 'request-timeout' : 'request-failed',
        undefined,
        cause,
      );
    }
  }

  async get(initial: URL, hops: SiteObservation[]) {
    let url = initial;
    const visited = new Set<string>();
    for (;;) {
      if (visited.has(url.href)) throw new SiteRefusal('redirect-cycle');
      if (visited.size > this.scope.profile.limits.maxRedirects)
        throw new SiteRefusal('redirect-limit');
      visited.add(url.href);
      const result = await this.request(url, hops);
      if (!result.next) return result;
      url = result.next;
    }
  }

  async document(url: URL) {
    const hops: SiteObservation[] = [];
    const label = this.scope.label(sha256Hex(url.href));
    try {
      const result = await this.get(url, hops);
      if (hops.length !== 1 || result.status !== 200)
        throw new SiteRefusal(`document-http-${hops.map((hop) => hop.status).join('-')}`);
      return { text: siteText(result.bytes), digest: sha256Hex(result.bytes) };
    } catch (cause) {
      this.check();
      if (cause instanceof SiteRefusal) throw new SiteRefusal(cause.code, label, cause);
      throw cause;
    }
  }
}
