import { sha256Hex } from '../../../src/canonical-json.ts';
import { CodedError } from '../../../src/coded-error.ts';
import { isLoopbackAddress } from '../traffic-switch/node-layout.ts';
import type { SiteMapping, SiteProfile } from './contract.ts';

/** Only codes and pre-approved labels cross the CLI boundary. Parser and fetch errors can quote whole documents. */
export class SiteRefusal extends CodedError<string> {
  constructor(
    code: string,
    readonly address?: string,
    cause?: unknown,
  ) {
    super(code, address ? `${address} ${code}` : code, { cause });
  }
}

function absolute(value: string, relativeTo?: URL): URL {
  if (
    !value ||
    value.length > 8192 ||
    /[\\#\s]/u.test(value) ||
    !URL.canParse(value, relativeTo?.href)
  )
    throw new SiteRefusal('url-invalid');
  const url = new URL(value, relativeTo);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new SiteRefusal('url-invalid');
  return url;
}

function origin(value: string): URL {
  const url = absolute(value);
  if (value !== url.origin) throw new SiteRefusal('origin-invalid');
  return url;
}

/** One allowlist for XML, manual redirects, HTML references, expected URLs and the actual GET. */
export class SiteScope {
  readonly routes = new Map<string, SiteMapping>();
  readonly labels = new Map<string, string>();
  readonly expected: Set<string> | undefined;
  readonly root: URL;
  private readonly targets = new Set<string>();

  constructor(readonly profile: SiteProfile) {
    for (const route of profile.origins) {
      const key = origin(route.origin).origin;
      if (this.routes.has(key)) throw new SiteRefusal('origin-duplicate');
      if ('target' in route) {
        const local = origin(route.target);
        if (!isLoopbackAddress(`${local.hostname}:${local.port}`))
          throw new SiteRefusal('target-not-loopback');
      }
      this.routes.set(key, route);
    }
    if (new Set(profile.languages).size !== profile.languages.length)
      throw new SiteRefusal('language-duplicate');
    this.root = this.url(profile.sitemap);
    for (const value of profile.publicPaths) {
      const url = this.url(value);
      if (url.href.includes('?')) throw new SiteRefusal('public-path-invalid');
      this.labels.set(sha256Hex(url.href), url.href);
    }
    if (profile.expectedUrls) {
      this.expected = new Set();
      for (const value of profile.expectedUrls) {
        const key = sha256Hex(this.url(value).href);
        if (this.expected.has(key))
          throw new SiteRefusal('expected-duplicate', this.label(key));
        this.expected.add(key);
      }
    }
  }

  label(key: string): string {
    return this.labels.get(key) ?? `url-sha256=${key}`;
  }

  url(value: string, relativeTo?: URL): URL {
    const url = absolute(value, relativeTo);
    this.route(url);
    return url;
  }

  route(url: URL): SiteMapping {
    const route = this.routes.get(url.origin);
    if (!route) throw new SiteRefusal('origin-denied');
    return route;
  }

  /** Resumed hops and fresh requests share one budget without retaining their raw locations. */
  countTarget(key: string) {
    this.targets.add(key);
    if (this.targets.size > this.profile.limits.maxTargets)
      throw new SiteRefusal('target-limit', this.label(key));
  }
}
