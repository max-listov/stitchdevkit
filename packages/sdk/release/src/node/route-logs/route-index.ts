import path from 'node:path';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import { readHostAppsCatalog } from '../../host-apps/catalog.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import {
  effectiveNginxLogFormats,
  effectiveNginxServers,
} from '../nginx/nginx-effective-logging.ts';
import { routeLoggingIdentity } from '../route/domain-policy.ts';
import { readNodeRouteRegistry } from '../route/registry.ts';
import { routeLogSources } from '../route/route-logging.ts';
import { NGINX_COMBINED_FORMAT } from './nginx-log-format.ts';
import { routePathPrefixMatches, sanitizeRouteHost } from './sanitize.ts';

/** Canonical deployment/route ownership attributed to an observed HTTP request. */
export interface RouteAttribution {
  readonly projectId: string;
  readonly deploymentId: string;
  readonly environment: string;
  readonly routeId: string;
  readonly domains: readonly string[];
  readonly pathPrefix: string;
}

/** One verified project-scoped nginx access log file discovered from node-owned logging or effective nginx config. */
export interface DiscoveredNginxAccessSource {
  readonly key: string;
  readonly file: string;
  /** The names of the formats its lines are written in: one, unless several servers share the file. */
  readonly formats: readonly string[];
  readonly primaryDomain: string;
  readonly domains: readonly string[];
  readonly attribution: RouteAttribution | null;
}

/** Index mapping hosts, path prefixes, and switch services to project routes without manual dictionaries. */
export interface NodeRouteAttributionIndex {
  readonly routes: readonly RouteAttribution[];
  readonly nginxSources: readonly DiscoveredNginxAccessSource[];
  /** Each format by its name, as the configuration of nginx declares it. */
  readonly nginxFormats: ReadonlyMap<string, string>;
  readonly lookupByHostPath: (
    host: string,
    requestPath: string,
  ) => RouteAttribution | null;
  readonly lookupBySwitchService: (
    service: string | undefined,
    host: string,
    requestPath: string,
  ) => RouteAttribution | null;
}

const EFFECTIVE_NGINX_CACHE_TTL_MS = 60_000;
interface EffectiveNginx {
  readonly servers: ReturnType<typeof effectiveNginxServers>;
  readonly formats: ReadonlyMap<string, string>;
}
let cachedEffectiveNginx:
  | (EffectiveNginx & { readonly key: string; readonly expiresAt: number })
  | null = null;

function sourceKeyOf(file: string): string {
  return sha256Hex(file).slice(0, 12);
}

function parseNginxCached(
  cacheKey: string,
  effectiveConfigText: string,
  nowMs: number,
): EffectiveNginx {
  if (
    cachedEffectiveNginx !== null &&
    cachedEffectiveNginx.key === cacheKey &&
    cachedEffectiveNginx.expiresAt > nowMs
  ) {
    return cachedEffectiveNginx;
  }
  cachedEffectiveNginx = {
    key: cacheKey,
    expiresAt: nowMs + EFFECTIVE_NGINX_CACHE_TTL_MS,
    servers: effectiveNginxServers(effectiveConfigText),
    formats: effectiveNginxLogFormats(effectiveConfigText),
  };
  return cachedEffectiveNginx;
}

function addRouteIfMissing(
  routes: RouteAttribution[],
  seen: Set<string>,
  identity: ReleaseObservationIdentity,
  routeId: string,
  domains: readonly string[],
  pathPrefix: string,
): void {
  const normalizedDomains = [
    ...new Set(domains.map(sanitizeRouteHost).filter(Boolean)),
  ].sort();
  const normalizedPrefix = pathPrefix || '/';
  const key = `${identity.projectId}|${identity.deploymentId}|${identity.environment}|${routeId}|${normalizedPrefix}|${normalizedDomains.join(',')}`;
  if (seen.has(key)) return;
  seen.add(key);
  routes.push({
    projectId: identity.projectId,
    deploymentId: identity.deploymentId,
    environment: identity.environment,
    routeId,
    domains: normalizedDomains,
    pathPrefix: normalizedPrefix,
  });
}

/**
 * Build the node's automatic route attribution table and project-scoped nginx access log inventory
 * from `catalog.json`, `routes.json`, `profile.routes?.logging` (`scope === 'project'` ONLY), and
 * optional effective nginx configuration.
 */
export async function buildNodeRouteAttributionIndex(input: {
  readonly stateRoot: string;
  readonly profile: HostAppsProfile | null;
  readonly effectiveNginxText?: string | null;
  readonly switchServiceRoutes?: ReadonlyMap<
    string,
    { readonly hosts: readonly string[]; readonly pathPrefix: string }
  >;
  readonly now?: () => Date;
}): Promise<NodeRouteAttributionIndex> {
  const routes: RouteAttribution[] = [];
  const seenRoutes = new Set<string>();
  const nginxByFile = new Map<string, DiscoveredNginxAccessSource>();
  const loggingOwner = input.profile?.routes?.logging;
  const domainPolicies = input.profile?.routes?.domainPolicies;
  const securityAccessFile = loggingOwner?.securityAccessFile ?? null;

  const catalogFile = path.join(input.stateRoot, 'catalog.json');
  // tolerates: a node with no catalog yet still yields an empty route index without crashing.
  const catalog = await readHostAppsCatalog(catalogFile).catch(() => null);
  if (catalog !== null) {
    for (const deployment of catalog.deployments) {
      for (const route of deployment.routes) {
        addRouteIfMissing(
          routes,
          seenRoutes,
          deployment.identity,
          route.id,
          route.domains,
          route.pathPrefix ?? '/',
        );
        if (loggingOwner !== undefined && route.logging !== undefined) {
          const normalizedRouteId = routeLoggingIdentity({
            identity: deployment.identity,
            routeId: route.id,
            domains: route.domains,
            ...(domainPolicies ? { domainPolicies } : {}),
          });
          const sources = routeLogSources({
            identity: deployment.identity,
            routeId: normalizedRouteId,
            policy: route.logging,
            ownership: loggingOwner,
          });
          for (const source of sources) {
            // Strictly scope === 'project' & kind === 'access'; NEVER expose shared-security logs.
            if (source.scope !== 'project' || source.kind !== 'access') continue;
            if (securityAccessFile !== null && source.file === securityAccessFile)
              continue;
            if (!nginxByFile.has(source.file)) {
              const domains = [
                ...new Set(route.domains.map(sanitizeRouteHost).filter(Boolean)),
              ];
              nginxByFile.set(source.file, {
                key: sourceKeyOf(source.file),
                file: source.file,
                formats: [source.format],
                primaryDomain: domains[0] ?? '',
                domains,
                attribution: {
                  projectId: deployment.identity.projectId,
                  deploymentId: deployment.identity.deploymentId,
                  environment: deployment.identity.environment,
                  routeId: route.id,
                  domains,
                  pathPrefix: route.pathPrefix ?? '/',
                },
              });
            }
          }
        }
      }
    }
  }

  // tolerates: a node without a route registry still uses catalog routes.
  const registry = await readNodeRouteRegistry(input.stateRoot).catch(() => null);
  if (registry !== null) {
    for (const entry of registry.routes) {
      addRouteIfMissing(
        routes,
        seenRoutes,
        entry.identity,
        entry.routeId,
        entry.domains,
        '/',
      );
    }
  }

  const lookupByHostPath = (
    host: string,
    requestPath: string,
  ): RouteAttribution | null => {
    const cleanHost = sanitizeRouteHost(host);
    if (cleanHost.length === 0) return null;
    let best: RouteAttribution | null = null;
    let bestLen = -1;
    for (const route of routes) {
      if (!route.domains.includes(cleanHost)) continue;
      if (!routePathPrefixMatches(route.pathPrefix, requestPath)) continue;
      if (route.pathPrefix.length > bestLen) {
        best = route;
        bestLen = route.pathPrefix.length;
      }
    }
    return best;
  };

  let nginxFormats: ReadonlyMap<string, string> = new Map([
    ['combined', NGINX_COMBINED_FORMAT],
  ]);
  if (input.effectiveNginxText) {
    const nowMs = (input.now ?? (() => new Date()))().getTime();
    const { servers, formats } = parseNginxCached(
      `${input.stateRoot}:${sha256Hex(input.effectiveNginxText).slice(0, 16)}`,
      input.effectiveNginxText,
      nowMs,
    );
    nginxFormats = formats;
    const fileServers = new Map<
      string,
      Array<{
        readonly format: string;
        readonly domains: readonly string[];
        readonly matchedRoutes: readonly RouteAttribution[];
      }>
    >();
    for (const server of servers) {
      const serverDomains = server.domains.map(sanitizeRouteHost).filter(Boolean);
      const matchedRoutes = routes.filter((route) =>
        serverDomains.some((domain) => route.domains.includes(domain)),
      );
      for (const ctx of server.logging) {
        for (const access of ctx.access) {
          if (
            !access.file.startsWith('/') ||
            access.file === '/dev/null' ||
            access.file.includes('$') ||
            (securityAccessFile !== null && access.file === securityAccessFile)
          ) {
            continue;
          }
          const entries = fileServers.get(access.file) ?? [];
          entries.push({
            format: access.format,
            domains: serverDomains,
            matchedRoutes,
          });
          fileServers.set(access.file, entries);
        }
      }
    }
    for (const [file, entries] of fileServers.entries()) {
      if (nginxByFile.has(file)) continue;
      const attributedEntries = entries.filter((entry) => entry.matchedRoutes.length > 0);
      if (attributedEntries.length === 0) continue;
      const distinctRoutes = new Set<string>();
      for (const entry of entries) {
        if (entry.matchedRoutes.length === 0) {
          distinctRoutes.add('__unattributed__');
        } else {
          for (const route of entry.matchedRoutes) {
            distinctRoutes.add(
              `${route.projectId}|${route.deploymentId}|${route.routeId}`,
            );
          }
        }
      }
      // Assign a default fallback attribution only when every server writing to this file belongs
      // to a single route. Multi-route/shared logs require per-line host/path attribution; a
      // single-domain multi-prefix server keeps its sole domain for combined lines without vhost.
      const singleOwner =
        distinctRoutes.size === 1
          ? (attributedEntries[0]?.matchedRoutes[0] ?? null)
          : null;
      const allDomains = [
        ...new Set(attributedEntries.flatMap((entry) => entry.domains)),
      ].sort();
      const primaryDomain =
        singleOwner !== null
          ? (attributedEntries[0]?.domains[0] ?? singleOwner.domains[0] ?? '')
          : !distinctRoutes.has('__unattributed__') && allDomains.length === 1
            ? (allDomains[0] ?? '')
            : '';
      nginxByFile.set(file, {
        key: sourceKeyOf(file),
        file,
        formats: [...new Set(entries.map((entry) => entry.format))],
        primaryDomain,
        domains: allDomains,
        attribution: singleOwner,
      });
    }
  }

  const switchServiceIndex = new Map<string, RouteAttribution>();
  if (input.switchServiceRoutes) {
    for (const [serviceName, routeSpec] of input.switchServiceRoutes.entries()) {
      for (const host of routeSpec.hosts) {
        const matched = lookupByHostPath(host, routeSpec.pathPrefix || '/');
        if (matched !== null) {
          switchServiceIndex.set(serviceName, matched);
          break;
        }
      }
    }
  }

  const lookupBySwitchService = (
    service: string | undefined,
    host: string,
    requestPath: string,
  ): RouteAttribution | null => {
    const cleanHost = sanitizeRouteHost(host);
    const byService = service ? switchServiceIndex.get(service) : undefined;
    const byHost = lookupByHostPath(cleanHost, requestPath);
    if (byService !== undefined) {
      if (byHost !== null && byHost.pathPrefix.length > byService.pathPrefix.length) {
        return byHost;
      }
      if (
        cleanHost.length === 0 ||
        (byService.domains.includes(cleanHost) &&
          routePathPrefixMatches(byService.pathPrefix, requestPath))
      ) {
        return byService;
      }
    }
    if (byHost !== null) return byHost;
    return byService ?? null;
  };

  return {
    routes,
    nginxFormats,
    nginxSources: [...nginxByFile.values()].sort((a, b) => a.file.localeCompare(b.file)),
    lookupByHostPath,
    lookupBySwitchService,
  };
}
