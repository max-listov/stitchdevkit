import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import type { HostRouteDeclaration } from '../../contract/routing.ts';
import { servedDirectoryUrl } from '../../contract/static-site.ts';
import {
  type EffectiveNginxServer,
  effectiveLocationRoot,
  serverDestinations,
} from '../nginx/nginx-effective-logging.ts';
import { type NginxDirective, nginxDescendants } from '../nginx/nginx-grammar.ts';
import { inspectNginxProxyUpstream } from '../nginx/nginx-upstreams.ts';
import { routeCertificateFiles } from './issued-certificate.ts';
import type { HostRoutingRow } from './routing.ts';

type RouteReason = HostRoutingRow['reasons'][number];

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return (
    canonicalJson([...new Set(left)].sort()) === canonicalJson([...new Set(right)].sort())
  );
}

export function locationPrefix(directive: NginxDirective): string | null {
  if (directive.name !== 'location') return null;
  if (directive.args.length === 1 && directive.args[0]?.startsWith('/'))
    return directive.args[0];
  if (directive.args.length === 2 && directive.args[0] === '^~')
    return directive.args[1] ?? null;
  return null;
}

/**
 * What a server answers a declared route from. A proxied route is read by the server's upstreams
 * alone, as it always was: a location of files in such a server (a challenge directory, a
 * maintenance page) is not what the route leads to. A route of files is read by both, so that a
 * server that proxies where files were declared is seen and named.
 */
function answersFrom(
  server: EffectiveNginxServer,
  declaration: HostRouteDeclaration,
): string[] {
  return declaration.servedDirectory === undefined
    ? server.upstreams
    : serverDestinations(server);
}

/** A static redirect to the same HTTPS authority preserves the declared HTTP entry. */
function isHttpsRedirect(
  server: EffectiveNginxServer,
  declaration: HostRouteDeclaration,
): boolean {
  if (answersFrom(server, declaration).length || server.listeners.some((one) => one.tls))
    return false;
  const returns = server.directives.filter((one) => one.name === 'return');
  const root = server.directives.find((one) => locationPrefix(one) === '/');
  const directives = returns.length
    ? returns
    : (root?.children?.filter((one) => one.name === 'return') ?? []);
  const redirect = directives[0];
  if (directives.length !== 1 || !redirect || redirect.args.length !== 2) return false;
  const [code, destination] = redirect.args;
  if (!code || !['301', '302', '307', '308'].includes(code)) return false;
  return [
    'https://$host$request_uri',
    'https://$server_name$request_uri',
    ...declaration.domains.map((domain) => `https://${domain}$request_uri`),
  ].includes(destination ?? '');
}

function ownerConflict(
  declaration: HostRouteDeclaration,
  declarations: readonly HostRouteDeclaration[],
): boolean {
  return declarations.some(
    (other) =>
      other !== declaration &&
      other.domains.some((domain) => declaration.domains.includes(domain)) &&
      (canonicalJson(other.deployment) === canonicalJson(declaration.deployment)
        ? other.pathPrefix === declaration.pathPrefix
        : other.pathPrefix.startsWith(declaration.pathPrefix) ||
          declaration.pathPrefix.startsWith(other.pathPrefix)),
  );
}

/** Observe bindings; generator policy and project-owned proxy semantics grant no evidence. */
export function observeDeclaredRoute(input: {
  declaration: HostRouteDeclaration;
  declarations: readonly HostRouteDeclaration[];
  servers: readonly EffectiveNginxServer[];
  text: string;
}): Pick<
  HostRoutingRow,
  'effectiveDomains' | 'effectiveListeners' | 'effectiveUpstreams' | 'reasons'
> & { unknown: boolean } {
  const { declaration } = input;
  const certificate = routeCertificateFiles(declaration.tls, declaration.domains);
  const candidates = input.servers.filter((server) =>
    declaration.domains.some((domain) => server.domains.includes(domain)),
  );
  const services = candidates.filter(
    (server) => answersFrom(server, declaration).length > 0,
  );
  const redirects = candidates.filter((server) => isHttpsRedirect(server, declaration));
  const reasons: RouteReason[] = [];
  let unknown = candidates.some((server) => server.configurationUnresolved.length > 0);
  if (
    candidates.some(
      (server) =>
        nginxDescendants(server.directives, 'if').length > 0 ||
        nginxDescendants(server.directives, 'rewrite').length > 0,
    )
  )
    unknown = true;
  const listenerKeys = (server: EffectiveNginxServer) =>
    server.listeners.map((one) => `${one.port}:${one.tls}`);
  const actualListeners = candidates.flatMap((server) => server.listeners);
  const keys = candidates.flatMap(listenerKeys);
  const effectiveListeners = actualListeners.filter(
    (one, index) =>
      actualListeners.findIndex(
        (other) => other.port === one.port && other.tls === one.tls,
      ) === index,
  );
  if (
    !services.length ||
    services.length + redirects.length !== candidates.length ||
    (redirects.length > 0 &&
      services.some((server) => server.listeners.some((one) => !one.tls)))
  )
    reasons.push('missing-server');
  if (candidates.some((server) => !sameSet(server.domains, declaration.domains)))
    reasons.push('domain-mismatch');
  if (
    new Set(keys).size !== keys.length ||
    !sameSet(
      keys,
      declaration.listeners.map((one) => `${one.port}:${one.tls}`),
    )
  )
    reasons.push('listener-mismatch');
  if (ownerConflict(declaration, input.declarations)) reasons.push('owner-conflict');
  const groupUpstreams = input.declarations
    .filter(
      (one) =>
        canonicalJson(one.deployment) === canonicalJson(declaration.deployment) &&
        sameSet(one.domains, declaration.domains),
    )
    .flatMap((one) => one.upstream ?? []);
  const effectiveUpstreams: string[] = [];
  for (const server of services) {
    const locations = server.directives.filter(
      (one) => locationPrefix(one) === declaration.pathPrefix,
    );
    const location = locations[0];
    if (declaration.servedDirectory !== undefined) {
      /*
       * A route of files: what answers the site's root is the directory the deployment's link
       * names, and the server proxies nowhere. The directory is the `root` that applies where
       * `/` is answered: the location's own, the server's when the location names none, the
       * server's again when there is no such location. Another directory there is a mismatch
       * whatever a side location serves; an `alias`, a condition or a rewrite at server level
       * leaves the answer unknown. The forms the node writes (a file resolved by `try_files`,
       * the redirects of a page's other spellings) are its own and are read as such.
       */
      if (locations.length > 1) {
        reasons.push('path-mismatch');
        continue;
      }
      const applies = location
        ? effectiveLocationRoot(server.directives, location)
        : (server.directives.find((one) => one.name === 'root')?.args.join(' ') ?? null);
      const answered = applies === null ? [] : [servedDirectoryUrl(applies)];
      effectiveUpstreams.push(...answered);
      if (
        server.upstreams.length > 0 ||
        !sameSet(answered, [declaration.servedDirectory])
      )
        reasons.push('upstream-mismatch');
      if (
        server.directives.some((one) => ['if', 'rewrite', 'return'].includes(one.name)) ||
        nginxDescendants(server.directives, 'alias').length > 0
      )
        unknown = true;
      if (server.listeners.some((one) => one.tls)) {
        const references = [...server.certificateFiles, ...server.keyFiles];
        if (references.some((one) => one.includes('$'))) unknown = true;
        else if (
          certificate.owner === 'none' ||
          !sameSet(server.certificateFiles, [certificate.certificateFile]) ||
          !sameSet(server.keyFiles, [certificate.keyFile])
        )
          reasons.push('tls-mismatch');
      }
      continue;
    }
    if (locations.length !== 1 || !location) {
      reasons.push('path-mismatch');
      continue;
    }
    const body = location.children ?? [];
    if (declaration.upstream === undefined) {
      unknown = true;
      continue;
    }
    const upstreams = nginxDescendants(body, 'proxy_pass').map((one) =>
      one.args.join(' '),
    );
    effectiveUpstreams.push(...upstreams);
    if (upstreams.length !== 1) unknown = true;
    const expected = new URL(declaration.upstream).origin;
    const origins = new Set(groupUpstreams.map((one) => new URL(one).origin));
    for (const proxy of server.upstreams) {
      const evidence = inspectNginxProxyUpstream(input.text, proxy);
      if (evidence.status === 'unresolved') unknown = true;
      else if (
        evidence.status === 'inactive' ||
        !origins.has(new URL(evidence.upstream).origin) ||
        (upstreams.includes(proxy) && new URL(evidence.upstream).origin !== expected)
      )
        reasons.push('upstream-mismatch');
    }
    if (
      body.some((one) => ['if', 'rewrite', 'try_files', 'return'].includes(one.name)) ||
      server.directives.some((one) => ['if', 'rewrite', 'return'].includes(one.name))
    )
      unknown = true;
    if (
      location.args[0] !== '^~' &&
      server.directives.some(
        (one) => one.name === 'location' && ['~', '~*', '='].includes(one.args[0] ?? ''),
      )
    )
      unknown = true;
    if (server.listeners.some((one) => one.tls)) {
      const references = [...server.certificateFiles, ...server.keyFiles];
      if (references.some((one) => one.includes('$'))) unknown = true;
      else if (
        certificate.owner === 'none' ||
        !sameSet(server.certificateFiles, [certificate.certificateFile]) ||
        !sameSet(server.keyFiles, [certificate.keyFile])
      )
        reasons.push('tls-mismatch');
    }
  }
  if (unknown) reasons.push('effective-config-unresolved');
  return {
    effectiveDomains: [...new Set(candidates.flatMap((server) => server.domains))].sort(),
    effectiveListeners,
    effectiveUpstreams,
    reasons: [...new Set(reasons)],
    unknown,
  };
}
