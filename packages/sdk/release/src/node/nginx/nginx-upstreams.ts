import { nginxDescendants, parseEffectiveNginxConfig } from './nginx-grammar.ts';

type NginxProxyEvidence =
  | { status: 'resolved'; upstream: string }
  | { status: 'unresolved' }
  | { status: 'inactive' };

/** An ambiguous or dynamic pool is unknown; a configured down backend is a refusal. */
export function inspectNginxProxyUpstream(
  text: string,
  upstream: string,
): NginxProxyEvidence {
  if (upstream.includes('$')) return { status: 'unresolved' };
  const address = URL.parse(upstream);
  if (
    !address ||
    !['http:', 'https:'].includes(address.protocol) ||
    address.username ||
    address.password
  )
    return { status: 'unresolved' };
  if (address.port) return { status: 'resolved', upstream };
  const groups = nginxDescendants(
    parseEffectiveNginxConfig(text).directives,
    'upstream',
  ).filter((one) => one.args.length === 1 && one.args[0] === address.hostname);
  if (groups.length === 0) return { status: 'resolved', upstream };
  if (groups.length !== 1) return { status: 'unresolved' };
  const servers = groups[0]?.children?.filter((one) => one.name === 'server') ?? [];
  if (servers.length === 0 || servers.every((one) => one.args.includes('down')))
    return { status: 'inactive' };
  const endpoint = servers[0]?.args[0];
  const options = servers[0]?.args.slice(1) ?? [];
  if (
    servers.length !== 1 ||
    !endpoint ||
    endpoint.includes('$') ||
    endpoint.startsWith('unix:') ||
    options.some(
      (value) =>
        !/^(?:(?:weight|max_conns|max_fails)=[0-9]+|fail_timeout=[0-9]+(?:ms|s|m|h|d)?)$/.test(
          value,
        ),
    )
  )
    return { status: 'unresolved' };
  const resolved = URL.parse(`${address.protocol}//${endpoint}`);
  if (!resolved?.port) return { status: 'unresolved' };
  resolved.pathname = address.pathname;
  resolved.search = address.search;
  return {
    status: 'resolved',
    upstream: resolved
      .toString()
      .replace(/\/$/, address.pathname === '/' && !upstream.endsWith('/') ? '' : '/'),
  };
}

/** Strict writers accept only a single resolved endpoint. */
export function resolveNginxProxyUpstream(text: string, upstream: string): string | null {
  const evidence = inspectNginxProxyUpstream(text, upstream);
  return evidence.status === 'resolved' ? evidence.upstream : null;
}

export function nginxUpstreamsMatchBindings(
  text: string,
  actual: readonly string[],
  expected: readonly string[],
): boolean {
  const origins = new Set(expected.map((one) => new URL(one).origin));
  return actual.every((upstream) => {
    const resolved = resolveNginxProxyUpstream(text, upstream);
    return resolved !== null && origins.has(new URL(resolved).origin);
  });
}
