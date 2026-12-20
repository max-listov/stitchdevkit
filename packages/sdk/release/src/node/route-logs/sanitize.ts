/*
 * Pure L7 HTTP field sanitization shared by the nginx access-log parser and switch event adapter.
 * Strips query parameters, fragments, control characters, and rejects unsafe request IDs.
 */

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function stripControlBytes(raw: string, maxLen: number): string {
  let out = '';
  for (let index = 0; index < raw.length && out.length < maxLen; index += 1) {
    const code = raw.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) continue;
    out += raw[index] ?? '';
  }
  return out;
}

/** Lowercase hostname without port, trailing dot, or control bytes. */
export function sanitizeRouteHost(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    if (close > 0) host = host.slice(0, close + 1);
  } else {
    const colon = host.indexOf(':');
    if (colon > 0) host = host.slice(0, colon);
  }
  if (host.endsWith('.')) host = host.slice(0, -1);
  return stripControlBytes(host, 253);
}

/** Keep only the request path (never `?query` or `#fragment`), removing control bytes and bounding length. */
export function sanitizeRoutePath(raw: string): string {
  let pathOnly = raw.trim();
  const queryIdx = pathOnly.indexOf('?');
  if (queryIdx >= 0) pathOnly = pathOnly.slice(0, queryIdx);
  const hashIdx = pathOnly.indexOf('#');
  if (hashIdx >= 0) pathOnly = pathOnly.slice(0, hashIdx);
  const clean = stripControlBytes(pathOnly, 256);
  return clean.length > 0 ? clean : '/';
}

/** Uppercase ASCII HTTP method token bounded to 16 chars. */
export function sanitizeRouteMethod(raw: string): string {
  const clean = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 16);
  return clean.length > 0 ? clean : 'UNKNOWN';
}

/** Accept only strict `^[A-Za-z0-9._:-]{1,128}$` correlation IDs; reject headers/tokens with spaces. */
export function sanitizeRouteRequestId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return REQUEST_ID_PATTERN.test(trimmed) ? trimmed : null;
}

/** Match an HTTP status code against a `2xx | 3xx | 4xx | 5xx` filter class. */
export function matchesRouteStatusClass(
  status: number,
  statusClass: '2xx' | '3xx' | '4xx' | '5xx',
): boolean {
  if (statusClass === '2xx') return status >= 200 && status < 300;
  if (statusClass === '3xx') return status >= 300 && status < 400;
  if (statusClass === '4xx') return status >= 400 && status < 500;
  return status >= 500 && status < 600;
}

/** Whole-segment path prefix match shared by route attribution and double-count suppression. */
export function routePathPrefixMatches(prefix: string, requestPath: string): boolean {
  if (prefix === '/') return true;
  const normalized = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  return requestPath === normalized || requestPath.startsWith(`${normalized}/`);
}
