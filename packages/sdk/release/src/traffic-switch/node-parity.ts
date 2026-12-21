import type { HostAppsCatalog } from '../host-apps/contract.ts';
import type { TrafficSwitchStatus } from './contract.ts';
import { observeNginxSwitchParity } from './node-nginx-routes.ts';
import type { TrafficSwitchParityFinding } from './node-report.ts';
import { legacyUnscopedSwitchServiceName, switchServiceName } from './service-name.ts';

function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim();
  if (trimmed === '' || trimmed === '/') return '/';
  const withoutTrailing = trimmed.replace(/\/+$/u, '');
  return withoutTrailing === '' ? '/' : withoutTrailing;
}

function prefixMatches(servicePrefix: string, requestPrefix: string): boolean {
  const sp = normalizePrefix(servicePrefix);
  const rp = normalizePrefix(requestPrefix);
  if (sp === '/') return true;
  return rp === sp || rp.startsWith(`${sp}/`);
}

function switchHasRouteFor(
  status: TrafficSwitchStatus,
  host: string,
  pathPrefix: string,
): boolean {
  const hostLower = host.toLowerCase();
  for (const service of status.services) {
    const hosts = service.hosts.map((one) => one.toLowerCase());
    if (hosts.length > 0 && !hosts.includes(hostLower)) continue;
    if (prefixMatches(service.pathPrefix, pathPrefix)) return true;
  }
  return false;
}

/**
 * Audit node-wide parity across `devkit-switch`, `catalog.json`, and effective `nginx` config.
 * Pure, side-effect-free, and deterministic: only checks each boundary whose input was supplied.
 */
export function auditTrafficSwitchParity(input: {
  readonly status: TrafficSwitchStatus;
  readonly catalog?: HostAppsCatalog | null;
  readonly effectiveNginxText?: string | null;
}): TrafficSwitchParityFinding[] {
  const findings: TrafficSwitchParityFinding[] = [];
  const { status, catalog, effectiveNginxText } = input;

  if (catalog !== undefined && catalog !== null) {
    const canonicalNames = new Set<string>();
    const legacyNames = new Set<string>();
    for (const deployment of catalog.deployments) {
      for (const route of deployment.routes) {
        if (route.upstream === undefined) continue;
        const canonical = switchServiceName(deployment.identity, route.id);
        const legacy = legacyUnscopedSwitchServiceName(deployment.identity, route.id);
        canonicalNames.add(canonical);
        if (legacy !== canonical) legacyNames.add(legacy);
      }
    }
    for (const svc of status.services) {
      if (canonicalNames.has(svc.name)) continue;
      if (legacyNames.has(svc.name)) {
        findings.push({
          code: 'switch-service-legacy-name',
          service: svc.name,
          host: svc.hosts[0] ?? null,
          pathPrefix: svc.pathPrefix,
          detail: `devkit-switch service "${svc.name}" (${svc.target.address}) uses a legacy unscoped name; migrate it to a project-scoped service key`,
        });
      } else {
        findings.push({
          code: 'switch-service-orphaned',
          service: svc.name,
          host: svc.hosts[0] ?? null,
          pathPrefix: svc.pathPrefix,
          detail: `devkit-switch service "${svc.name}" (target ${svc.target.address}, hosts: ${svc.hosts.join(', ') || '*'}) matches no active route in catalog.json`,
        });
      }
    }
  }

  if (typeof effectiveNginxText === 'string' && effectiveNginxText.length > 0) {
    const observed = observeNginxSwitchParity({
      effectiveText: effectiveNginxText,
      listen: status.listen,
    });
    if (observed !== null) {
      for (const entry of observed) {
        if (!entry.routesToSwitch) continue;
        if (!switchHasRouteFor(status, entry.host, entry.pathPrefix)) {
          findings.push({
            code: 'nginx-switch-host-unrouted',
            service: null,
            host: entry.host,
            pathPrefix: entry.pathPrefix,
            detail: `nginx proxies ${entry.host}${entry.pathPrefix} to devkit-switch at ${status.listen}, but devkit-switch holds no matching route`,
          });
        }
      }
      for (const svc of status.services) {
        for (const rawHost of svc.hosts) {
          const host = rawHost.toLowerCase();
          const matchingNginx = observed.filter(
            (entry) =>
              entry.host === host &&
              (prefixMatches(svc.pathPrefix, entry.pathPrefix) ||
                prefixMatches(entry.pathPrefix, svc.pathPrefix)),
          );
          for (const entry of matchingNginx) {
            if (!entry.routesToSwitch && entry.bypassUpstreams.length > 0) {
              findings.push({
                code: 'switch-service-nginx-bypass',
                service: svc.name,
                host,
                pathPrefix: entry.pathPrefix,
                detail: `devkit-switch holds "${svc.name}" for ${host} (${svc.pathPrefix}), but nginx proxies ${host}${entry.pathPrefix} directly to ${entry.bypassUpstreams.join(', ')} bypassing ${status.listen}`,
              });
            }
          }
        }
      }
    }
  }

  findings.sort((left, right) => {
    const a = `${left.code}\u0000${left.service ?? ''}\u0000${left.host ?? ''}\u0000${left.pathPrefix ?? ''}`;
    const b = `${right.code}\u0000${right.service ?? ''}\u0000${right.host ?? ''}\u0000${right.pathPrefix ?? ''}`;
    return a.localeCompare(b);
  });
  return findings;
}
