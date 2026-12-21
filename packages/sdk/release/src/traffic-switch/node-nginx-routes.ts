import type { NginxEffectiveConfig } from '../node/nginx/nginx-effective-config.ts';
import {
  type NginxDirective,
  nginxDescendants,
  parseEffectiveNginxConfig,
} from '../node/nginx/nginx-grammar.ts';
import { resolveNginxProxyUpstream } from '../node/nginx/nginx-upstreams.ts';
import { locationPrefix } from '../node/route/route-observation.ts';

/** Declared route facts needed to verify a project-owned nginx vhost against `devkit-switch`. */
export interface ProjectOwnedSwitchRoute {
  readonly id: string;
  readonly domains: readonly string[];
  readonly pathPrefix: string;
}

/** Reader returning `nginx -T` output or `unavailable`. */
export type EffectiveNginxReader = () => Promise<NginxEffectiveConfig>;

const NON_REDIRECT_HANDLER_DIRECTIVES: ReadonlySet<string> = new Set([
  'proxy_pass',
  'try_files',
  'alias',
  'rewrite',
  'fastcgi_pass',
  'uwsgi_pass',
  'grpc_pass',
  'scgi_pass',
]);

const ROOT_TRY_FILES_BLOCKING_DIRECTIVES: ReadonlySet<string> = new Set([
  'return',
  'fastcgi_pass',
  'uwsgi_pass',
  'grpc_pass',
  'scgi_pass',
]);

const REDIRECT_STATUS_CODES: ReadonlySet<string> = new Set(['301', '302', '307', '308']);

interface ParsedHttpServer {
  readonly domains: readonly string[];
  readonly body: NginxDirective[];
  readonly httpDirectives: readonly NginxDirective[];
}

/** Run an effective-nginx reader fail-closed so missing `nginx`, timeouts, or size caps yield `unavailable`. */
export async function safeEffectiveNginx(
  read: EffectiveNginxReader,
): Promise<NginxEffectiveConfig> {
  try {
    return await read();
  } catch {
    // tolerates: missing nginx binary, timeout, or output-limit error; project-owned vhost checks fail closed.
    return { status: 'unavailable' };
  }
}

/** Lazily memoize a single fail-closed `nginx -T` read across multiple callers in one inspection. */
export function memoizedEffectiveNginx(read: EffectiveNginxReader): EffectiveNginxReader {
  let pending: Promise<NginxEffectiveConfig> | undefined;
  return () => {
    pending ??= safeEffectiveNginx(read);
    return pending;
  };
}

function normalizePathPrefix(prefix: string): string {
  const trimmed = prefix.trim();
  if (trimmed === '' || trimmed === '/') return '/';
  const withoutTrailing = trimmed.replace(/\/+$/u, '');
  return withoutTrailing === '' ? '/' : withoutTrailing;
}

function isWithinPrefix(candidate: string, base: string): boolean {
  return base === '/' || candidate === base || candidate.startsWith(`${base}/`);
}

function serverDomains(body: readonly NginxDirective[]): string[] {
  return [
    ...new Set(
      body
        .filter((child) => child.name === 'server_name')
        .flatMap((child) => child.args)
        .filter((value) => value !== '_')
        .map((value) => value.toLowerCase()),
    ),
  ].sort();
}

function collectHttpServers(directives: readonly NginxDirective[]): ParsedHttpServer[] {
  const servers: ParsedHttpServer[] = [];
  for (const entry of directives) {
    if (entry.name === 'server' && entry.children) {
      servers.push({
        domains: serverDomains(entry.children),
        body: entry.children,
        httpDirectives: [],
      });
      continue;
    }
    if (entry.name !== 'http' || !entry.children) continue;
    const httpDirectives = entry.children;
    for (const child of httpDirectives) {
      if (child.name !== 'server' || !child.children) continue;
      servers.push({
        domains: serverDomains(child.children),
        body: child.children,
        httpDirectives,
      });
    }
  }
  return servers;
}

/** A `return` that sends the client to an absolute URL: it answers without reaching an upstream. */
function isRedirectReturn(directive: NginxDirective): boolean {
  if (directive.name !== 'return' || directive.args.length !== 2) return false;
  const [code, destination] = directive.args;
  const target = destination?.toLowerCase() ?? '';
  return (
    code !== undefined &&
    REDIRECT_STATUS_CODES.has(code) &&
    ['https://', 'http://', '$scheme://'].some((scheme) => target.startsWith(scheme))
  );
}

function isRedirectOrNotFoundReturn(directive: NginxDirective): boolean {
  if (isRedirectReturn(directive)) return true;
  return (
    directive.name === 'return' &&
    directive.args.length >= 1 &&
    directive.args[0] === '404'
  );
}

function isAcmeChallengeLocation(directive: NginxDirective): boolean {
  if (directive.name !== 'location') return false;
  const prefix = locationPrefix(directive);
  return prefix !== null && normalizePathPrefix(prefix) === '/.well-known/acme-challenge';
}

function hasRootOutsideAcme(directives: readonly NginxDirective[]): boolean {
  for (const directive of directives) {
    if (isAcmeChallengeLocation(directive)) continue;
    if (directive.name === 'root') return true;
    if (directive.children && hasRootOutsideAcme(directive.children)) return true;
  }
  return false;
}

function hasServerWideRedirect(body: readonly NginxDirective[]): boolean {
  for (const directive of body) {
    if (isRedirectReturn(directive)) return true;
    if (directive.name === 'if' && directive.children) {
      if (directive.children.some(isRedirectReturn)) return true;
    }
    if (directive.name === 'location' && directive.children) {
      const prefix = locationPrefix(directive);
      if (
        prefix !== null &&
        normalizePathPrefix(prefix) === '/' &&
        directive.children.some(isRedirectReturn)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * A server block that only sends its clients elsewhere: HTTP to HTTPS, or a second name to the
 * primary one over TLS (`www` to the bare domain). It never reaches a process, so it is neither a
 * route through the switch nor one around it. A `return 503`, a `root`, or any proxy or rewrite
 * makes it a block that serves.
 */
function isRedirectOnly(server: ParsedHttpServer): boolean {
  for (const name of NON_REDIRECT_HANDLER_DIRECTIVES) {
    if (nginxDescendants(server.body, name).length > 0) return false;
  }
  if (hasRootOutsideAcme(server.body)) return false;
  const returns = nginxDescendants(server.body, 'return');
  if (returns.length === 0) return false;
  if (!returns.every(isRedirectOrNotFoundReturn)) return false;
  return hasServerWideRedirect(server.body);
}

function hasHttp11(scopes: readonly (readonly NginxDirective[])[]): boolean {
  for (let index = scopes.length - 1; index >= 0; index -= 1) {
    const scope = scopes[index] ?? [];
    const versions = scope.filter((directive) => directive.name === 'proxy_http_version');
    if (versions.length === 0) continue;
    const latest = versions[versions.length - 1];
    return latest?.args.length === 1 && latest.args[0] === '1.1';
  }
  return false;
}

/**
 * Match nginx's own `proxy_set_header` inheritance rule: headers inherit from an enclosing block
 * only when the current block defines zero `proxy_set_header` directives. Any single
 * `proxy_set_header` in an inner scope resets all outer headers unless repeated there.
 */
function hasValidHostHeader(
  scopes: readonly (readonly NginxDirective[])[],
  domainLower: string,
): boolean {
  for (let index = scopes.length - 1; index >= 0; index -= 1) {
    const scope = scopes[index] ?? [];
    const headers = scope.filter((directive) => directive.name === 'proxy_set_header');
    if (headers.length === 0) continue;
    const hostHeaders = headers.filter(
      (directive) => directive.args[0]?.toLowerCase() === 'host',
    );
    if (hostHeaders.length === 0) return false;
    return hostHeaders.every((directive) => {
      const value = directive.args.slice(1).join(' ').trim().toLowerCase();
      return value === '$host' || value === '$http_host' || value === domainLower;
    });
  }
  return false;
}

function proxyPassPreservesPrefix(
  raw: string,
  currentLocationRawPrefix: string | null,
): boolean {
  const schemeEnd = raw.indexOf('://');
  const pathStart = schemeEnd >= 0 ? raw.indexOf('/', schemeEnd + 3) : -1;
  if (pathStart < 0) return true;
  const rawPath = raw.slice(pathStart).split('?')[0] ?? '';
  return currentLocationRawPrefix !== null && rawPath === currentLocationRawPrefix;
}

interface ProxyPassCheck {
  readonly domainLower: string;
  readonly normalizedPrefix: string;
  readonly switchOrigin: string;
  readonly resolveUpstream: (raw: string) => string | null;
}

function checkProxyPassesInBlock(
  directives: readonly NginxDirective[],
  outerScopes: readonly (readonly NginxDirective[])[],
  currentLocationRawPrefix: string | null,
  check: ProxyPassCheck,
): { readonly ok: boolean; readonly count: number } {
  const scopes = [...outerScopes, directives];
  let count = 0;
  for (const directive of directives) {
    if (directive.name === 'rewrite' && check.normalizedPrefix !== '/') {
      const flag = directive.args.at(-1);
      if (flag !== 'redirect' && flag !== 'permanent') return { ok: false, count };
      continue;
    }
    if (directive.name === 'proxy_pass') {
      if (directive.args.length !== 1 || !directive.args[0]) {
        return { ok: false, count };
      }
      const raw = directive.args[0];
      const resolved = check.resolveUpstream(raw);
      const resolvedUrl = resolved === null ? null : URL.parse(resolved);
      if (resolvedUrl === null || resolvedUrl.origin !== check.switchOrigin) {
        return { ok: false, count };
      }
      if (!proxyPassPreservesPrefix(raw, currentLocationRawPrefix)) {
        return { ok: false, count };
      }
      if (!hasHttp11(scopes) || !hasValidHostHeader(scopes, check.domainLower)) {
        return { ok: false, count };
      }
      count += 1;
      continue;
    }
    if (directive.children && directive.name === 'location') {
      const nestedPrefix = locationPrefix(directive);
      const nested = checkProxyPassesInBlock(
        directive.children,
        scopes,
        nestedPrefix,
        check,
      );
      if (!nested.ok) return { ok: false, count };
      count += nested.count;
      continue;
    }
    if (
      directive.children &&
      (directive.name === 'if' || directive.name === 'limit_except')
    ) {
      const nested = checkProxyPassesInBlock(
        directive.children,
        scopes,
        currentLocationRawPrefix,
        check,
      );
      if (!nested.ok) return { ok: false, count };
      count += nested.count;
    }
  }
  return { ok: true, count };
}

function locationMatchesPrefix(
  location: NginxDirective,
  normalizedPrefix: string,
  suppressRegexForRoute: boolean,
): 'primary' | 'overlapping' | 'unrelated' {
  const prefix = locationPrefix(location);
  if (prefix !== null) {
    const normalized = normalizePathPrefix(prefix);
    if (normalized === normalizedPrefix) return 'primary';
    if (isWithinPrefix(normalized, normalizedPrefix)) return 'overlapping';
    return 'unrelated';
  }
  if (location.args.length === 2 && location.args[0] === '=' && location.args[1]) {
    const normalized = normalizePathPrefix(location.args[1]);
    if (isWithinPrefix(normalized, normalizedPrefix)) return 'overlapping';
    return 'unrelated';
  }
  const isNamed =
    location.args.length === 1 && (location.args[0]?.startsWith('@') ?? false);
  if (isNamed) return 'overlapping';
  const isRegex =
    location.args.length === 2 && (location.args[0] === '~' || location.args[0] === '~*');
  if (isRegex) {
    if (normalizedPrefix !== '/' && suppressRegexForRoute) return 'unrelated';
    return 'overlapping';
  }
  return 'unrelated';
}

function namedLocationName(location: NginxDirective): string | null {
  return location.args.length === 1 && location.args[0]?.startsWith('@')
    ? location.args[0]
    : null;
}

function tryFilesNamedTargets(directives: readonly NginxDirective[]): string[] {
  if (
    directives.some((directive) => ROOT_TRY_FILES_BLOCKING_DIRECTIVES.has(directive.name))
  ) {
    return [];
  }
  const targets: string[] = [];
  for (const directive of directives) {
    if (directive.name !== 'try_files' || directive.args.length < 2) continue;
    const fallback = directive.args.at(-1);
    if (fallback?.startsWith('@')) targets.push(fallback);
  }
  return targets;
}

function serverRoutesThroughSwitch(
  server: ParsedHttpServer,
  check: ProxyPassCheck,
): boolean {
  const allLocations = nginxDescendants(server.body, 'location');
  const hasPreferPrefixForRoute =
    check.normalizedPrefix !== '/' &&
    server.body.some(
      (directive) =>
        directive.name === 'location' &&
        directive.args.length === 2 &&
        directive.args[0] === '^~' &&
        normalizePathPrefix(directive.args[1] ?? '') === check.normalizedPrefix,
    );
  const hasLongerPlainSubprefix =
    hasPreferPrefixForRoute &&
    allLocations.some((directive) => {
      const prefix = locationPrefix(directive);
      if (prefix === null) return false;
      const normalized = normalizePathPrefix(prefix);
      return (
        normalized !== check.normalizedPrefix &&
        isWithinPrefix(normalized, check.normalizedPrefix) &&
        directive.args[0] !== '^~'
      );
    });
  const suppressRegexForRoute = hasPreferPrefixForRoute && !hasLongerPlainSubprefix;
  const outerScopes: readonly (readonly NginxDirective[])[] = [
    server.httpDirectives,
    server.body,
  ];
  let primaryProxyCount = 0;
  const namedProxyCounts = new Map<string, number>();
  const rootTryFilesTargets: string[] = [];
  for (const directive of server.body) {
    if (directive.name === 'location') {
      const match = locationMatchesPrefix(
        directive,
        check.normalizedPrefix,
        suppressRegexForRoute,
      );
      if (match === 'unrelated' || !directive.children) continue;
      const rawPrefix = locationPrefix(directive);
      const result = checkProxyPassesInBlock(
        directive.children,
        outerScopes,
        rawPrefix,
        check,
      );
      if (!result.ok) return false;
      if (match === 'primary') {
        primaryProxyCount += result.count;
        if (
          check.normalizedPrefix === '/' &&
          rawPrefix !== null &&
          normalizePathPrefix(rawPrefix) === '/'
        ) {
          rootTryFilesTargets.push(...tryFilesNamedTargets(directive.children));
        }
      }
      const named = namedLocationName(directive);
      if (named !== null) {
        namedProxyCounts.set(named, (namedProxyCounts.get(named) ?? 0) + result.count);
      }
      continue;
    }
    if (
      directive.children &&
      (directive.name === 'if' || directive.name === 'limit_except')
    ) {
      const result = checkProxyPassesInBlock(
        directive.children,
        outerScopes,
        null,
        check,
      );
      if (!result.ok) return false;
    }
  }
  if (primaryProxyCount > 0) return true;
  if (check.normalizedPrefix !== '/') return false;
  return rootTryFilesTargets.some((name) => (namedProxyCounts.get(name) ?? 0) > 0);
}

/**
 * Determine which ungranted, project-owned routes nginx sends through `devkit-switch` at `listen`.
 * Fails closed on any parse error, unresolved config, non-redirect server without a matching
 * switch upstream, stripped non-root prefix, missing HTTP/1.1, or missing/invalid `Host` header.
 */
export function projectOwnedRoutesThroughSwitch(input: {
  readonly effectiveText: string;
  readonly listen: string;
  readonly routes: readonly ProjectOwnedSwitchRoute[];
}): ReadonlySet<string> {
  if (input.routes.length === 0) return new Set();
  const parsedListen = URL.parse(`http://${input.listen}`);
  if (parsedListen === null) return new Set();
  const switchOrigin = parsedListen.origin;
  let tree: ReturnType<typeof parseEffectiveNginxConfig>;
  try {
    tree = parseEffectiveNginxConfig(input.effectiveText);
  } catch {
    // tolerates: malformed, oversized, or recursively included nginx dump; fail closed with no matched routes.
    return new Set();
  }
  if (tree.unresolved.length > 0) return new Set();
  const servers = collectHttpServers(tree.directives);
  const upstreamCache = new Map<string, string | null>();
  const resolveUpstream = (raw: string): string | null => {
    if (upstreamCache.has(raw)) return upstreamCache.get(raw) ?? null;
    const resolved = resolveNginxProxyUpstream(input.effectiveText, raw);
    upstreamCache.set(raw, resolved);
    return resolved;
  };
  const matched = new Set<string>();
  for (const route of input.routes) {
    if (route.domains.length === 0) continue;
    const normalizedPrefix = normalizePathPrefix(route.pathPrefix);
    let allDomainsOk = true;
    let servedDomains = 0;
    for (const domain of route.domains) {
      const domainLower = domain.toLowerCase();
      const named = servers.filter((server) => server.domains.includes(domainLower));
      if (named.length === 0) {
        allDomainsOk = false;
        break;
      }
      const serving = named.filter((server) => !isRedirectOnly(server));
      /* A name every block of which only redirects carries nothing to the processes. */
      if (serving.length === 0) continue;
      servedDomains += 1;
      if (
        !serving.every((server) =>
          serverRoutesThroughSwitch(server, {
            domainLower,
            normalizedPrefix,
            switchOrigin,
            resolveUpstream,
          }),
        )
      ) {
        allDomainsOk = false;
        break;
      }
    }
    if (allDomainsOk && servedDomains > 0) matched.add(route.id);
  }
  return matched;
}

/** Observed nginx proxying for one served `(host, pathPrefix)` pair relative to `devkit-switch`. */
export interface ObservedNginxHostProxy {
  readonly host: string;
  readonly pathPrefix: string;
  readonly upstreams: readonly string[];
  readonly routesToSwitch: boolean;
  readonly bypassUpstreams: readonly string[];
}

function collectProxyPassesByPrefix(
  directives: readonly NginxDirective[],
  currentPrefix: string,
  out: Map<string, Set<string>>,
): void {
  for (const directive of directives) {
    if (directive.name === 'proxy_pass' && directive.args[0]) {
      const bucket = out.get(currentPrefix) ?? new Set<string>();
      bucket.add(directive.args[0]);
      out.set(currentPrefix, bucket);
      continue;
    }
    if (directive.children && directive.name === 'location') {
      const prefix = locationPrefix(directive);
      const nextPrefix = prefix === null ? currentPrefix : normalizePathPrefix(prefix);
      collectProxyPassesByPrefix(directive.children, nextPrefix, out);
      continue;
    }
    if (
      directive.children &&
      (directive.name === 'if' || directive.name === 'limit_except')
    ) {
      collectProxyPassesByPrefix(directive.children, currentPrefix, out);
    }
  }
}

/**
 * Inspect every non-redirect nginx `server` block in `effectiveText` and classify each served
 * `(host, pathPrefix)` by whether its `proxy_pass` targets `devkit-switch` at `listen` or
 * bypasses it directly to another upstream. Returns `null` on unparseable or unresolved config.
 */
export function observeNginxSwitchParity(input: {
  readonly effectiveText: string;
  readonly listen: string;
}): readonly ObservedNginxHostProxy[] | null {
  const parsedListen = URL.parse(`http://${input.listen}`);
  if (parsedListen === null) return null;
  const switchOrigin = parsedListen.origin;
  let tree: ReturnType<typeof parseEffectiveNginxConfig>;
  try {
    tree = parseEffectiveNginxConfig(input.effectiveText);
  } catch {
    // tolerates: malformed, oversized, or recursively included nginx dump; fail closed.
    return null;
  }
  if (tree.unresolved.length > 0) return null;
  const servers = collectHttpServers(tree.directives);
  const upstreamCache = new Map<string, string | null>();
  const resolveUpstream = (raw: string): string | null => {
    if (upstreamCache.has(raw)) return upstreamCache.get(raw) ?? null;
    const resolved = resolveNginxProxyUpstream(input.effectiveText, raw);
    upstreamCache.set(raw, resolved);
    return resolved;
  };
  const byKey = new Map<
    string,
    {
      readonly host: string;
      readonly pathPrefix: string;
      readonly upstreams: Set<string>;
      routesToSwitch: boolean;
      readonly bypassUpstreams: Set<string>;
    }
  >();
  for (const server of servers) {
    if (server.domains.length === 0 || isRedirectOnly(server)) continue;
    const rawByPrefix = new Map<string, Set<string>>();
    collectProxyPassesByPrefix(server.body, '/', rawByPrefix);
    for (const [pathPrefix, rawTargets] of rawByPrefix.entries()) {
      for (const host of server.domains) {
        const key = `${host}\u0000${pathPrefix}`;
        let entry = byKey.get(key);
        if (!entry) {
          entry = {
            host,
            pathPrefix,
            upstreams: new Set<string>(),
            routesToSwitch: false,
            bypassUpstreams: new Set<string>(),
          };
          byKey.set(key, entry);
        }
        for (const raw of rawTargets) {
          const resolved = resolveUpstream(raw);
          const url = resolved === null ? null : URL.parse(resolved);
          if (url === null) continue;
          entry.upstreams.add(url.origin);
          if (url.origin === switchOrigin) {
            entry.routesToSwitch = true;
          } else {
            entry.bypassUpstreams.add(url.origin);
          }
        }
      }
    }
  }
  return [...byKey.values()]
    .map((entry) => ({
      host: entry.host,
      pathPrefix: entry.pathPrefix,
      upstreams: [...entry.upstreams].sort(),
      routesToSwitch: entry.routesToSwitch,
      bypassUpstreams: [...entry.bypassUpstreams].sort(),
    }))
    .sort((left, right) =>
      left.host === right.host
        ? left.pathPrefix.localeCompare(right.pathPrefix)
        : left.host.localeCompare(right.host),
    );
}
