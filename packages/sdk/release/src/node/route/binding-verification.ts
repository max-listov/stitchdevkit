import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import type { DeploymentRouteRole } from '../../contract/routing.ts';
import {
  effectiveNginxServers,
  serverDestinations,
} from '../nginx/nginx-effective-logging.ts';
import { nginxDescendants } from '../nginx/nginx-grammar.ts';
import {
  nginxUpstreamsMatchBindings,
  resolveNginxProxyUpstream,
} from '../nginx/nginx-upstreams.ts';
import { type NodeRouteDomainPolicy, routeProxyUpstream } from './domain-policy.ts';
import type { NginxFragmentDriver } from './driver.ts';
import { type DeploymentRouteBinding, routeBindingDestination } from './schema.ts';

type Route = { role: DeploymentRouteRole; binding: DeploymentRouteBinding };

/** A named pool is accepted only while its sole static endpoint is this serving binding. */
export function verifyRouteProxyAliases(input: {
  routes: Route[];
  domainPolicy?: NodeRouteDomainPolicy;
  effectiveText: string;
}): string[] {
  const reasons: string[] = [];
  for (const route of input.routes) {
    const proxy = input.domainPolicy?.proxyPolicies[route.role.id];
    if (!proxy?.upstreamAlias) continue;
    const actual = resolveNginxProxyUpstream(
      input.effectiveText,
      routeProxyUpstream(route.binding, proxy),
    );
    if (actual !== routeProxyUpstream(route.binding, proxy, true))
      reasons.push(
        `Named upstream for ${route.role.id} does not prove its serving binding`,
      );
  }
  return reasons;
}

/** Read the installed include closure, rather than trusting unexpanded generated text. */
function verifyEffectiveRouteBindings(input: {
  file: string;
  contents: string;
  effectiveText: string;
  routes: Route[];
  domainPolicy?: NodeRouteDomainPolicy;
}): string[] {
  try {
    const servers = effectiveNginxServers(input.effectiveText, {
      file: input.file,
      contents: input.contents,
    });
    const reasons = verifyRouteProxyAliases(input);
    const expectedServers = effectiveNginxServers(input.contents);
    if (servers.length !== expectedServers.length)
      reasons.push('The installed include closure changes the declared server count');
    const sensitive = new Set([
      'listen',
      'server_name',
      'ssl_certificate',
      'ssl_certificate_key',
      'ssl_dhparam',
    ]);
    for (const [index, actual] of servers.entries()) {
      const expected = expectedServers[index];
      if (actual.unresolved.length) reasons.push(...actual.unresolved);
      const declarations = (server: typeof actual) =>
        canonicalJson(
          server.directives
            .filter((one) => sensitive.has(one.name))
            .map((one) => [one.name, one.args]),
        );
      if (!expected || declarations(actual) !== declarations(expected))
        reasons.push(
          'The installed include closure changes declared listeners, domains or TLS credentials',
        );
    }
    const servesFiles = input.routes.some((route) => route.binding.serving);
    const service = servers.filter(
      (one) => (servesFiles ? serverDestinations(one) : one.upstreams).length > 0,
    );
    const server = service.length === 1 ? service[0] : undefined;
    if (!server)
      return [...reasons, 'The installed include closure has no unique service server'];
    if (server.unresolved.length) reasons.push(...server.unresolved);
    const proxied = input.routes.filter((route) => !route.binding.serving);
    const served = input.routes.flatMap((route) =>
      route.binding.serving ? [routeBindingDestination(route.binding)] : [],
    );
    if (
      !nginxUpstreamsMatchBindings(
        input.effectiveText,
        server.upstreams,
        proxied.map((route) => routeProxyUpstream(route.binding, undefined, true)),
      ) ||
      (servesFiles &&
        canonicalJson(server.served) !== canonicalJson([...new Set(served)].sort()))
    )
      reasons.push(
        'The installed include closure routes to an undeclared serving endpoint',
      );
    for (const route of input.routes) {
      if (
        canonicalJson(server.domains) !== canonicalJson([...route.binding.domains].sort())
      )
        reasons.push(`The installed domain set does not own ${route.role.id}`);
      const locations = server.directives.filter(
        (one) => one.name === 'location' && one.args.join(' ') === route.role.pathPrefix,
      );
      if (route.binding.serving) {
        /* Files: the one location of the route names the directory, and proxies nowhere. */
        const roots = locations.flatMap((one) =>
          (one.children ?? []).filter((child) => child.name === 'root'),
        );
        if (
          locations.length !== 1 ||
          roots.length !== 1 ||
          roots[0]?.args.join(' ') !== route.binding.serving.directory ||
          nginxDescendants(locations[0]?.children ?? [], 'proxy_pass').length > 0
        )
          reasons.push(
            `The installed location does not prove the binding for ${route.role.id}`,
          );
        continue;
      }
      const upstreams = locations.flatMap((one) =>
        nginxDescendants(one.children ?? [], 'proxy_pass').map((proxy) =>
          resolveNginxProxyUpstream(input.effectiveText, proxy.args.join(' ')),
        ),
      );
      if (
        locations.length !== 1 ||
        upstreams.length !== 1 ||
        upstreams[0] !==
          routeProxyUpstream(
            route.binding,
            input.domainPolicy?.proxyPolicies[route.role.id],
            true,
          )
      )
        reasons.push(
          `The installed location does not prove the binding for ${route.role.id}`,
        );
    }
    return reasons;
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
}

export async function readInstalledRouteBindingReasons(
  input: Omit<Parameters<typeof verifyEffectiveRouteBindings>[0], 'effectiveText'> & {
    driver: NginxFragmentDriver;
  },
): Promise<string[]> {
  try {
    const observed = await input.driver.effectiveConfig();
    return observed.status === 'ok'
      ? verifyEffectiveRouteBindings({ ...input, effectiveText: observed.text })
      : ['The installed include closure is unavailable'];
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
}
