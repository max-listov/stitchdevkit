import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { StaticServing } from '../../contract/static-site-contract.ts';
import { type NginxDirective, nginxFileDirectives } from '../nginx/nginx-grammar.ts';
import type { NodeRouteDomainPolicy } from './domain-policy.ts';

/**
 * What a hand-written vhost did that the node's fragment for the same names will do, read from
 * its own text, and the lines it did that no field of a grant can carry.
 *
 * The node's fragment replaces the whole file, so everything the file did and the grant does not
 * say is gone after the switch — a redirect to https, TLS options, a guard against scanners —
 * while the site still answers. The fields here are the ones `routes.domainPolicies` already has;
 * the site's own locations are its `serving` properties, and only what they do not explain is a
 * loss.
 */
export interface PredecessorReading {
  /** The grant fields the vhost's behaviour maps onto. */
  proposed: {
    redirectHttpToHttps: boolean;
    additionalListenAddresses: string[];
    http2: boolean;
    serverIncludes: string[];
    tlsIncludes: string[];
    sslDhparamFile?: string;
    clientMaxBodySize?: string;
    acmeRoot?: string;
  };
  /** The vhost guards against scanners in a server the node's own logging covers. */
  scannerGuard: boolean;
  /** The vhost writes its own access or error log, which the node's logging writes in its place. */
  ownLogs: boolean;
  /** Directives no grant field carries, as their text. */
  uncarried: string[];
}

/** The contents of a file the vhost includes, or null when it cannot be read. */
export type IncludedFile = (file: string) => NginxDirective[] | null;

const text = (directive: NginxDirective): string =>
  directive.children
    ? `${directive.name} ${directive.args.join(' ')} { … }`
    : `${directive.name} ${directive.args.join(' ')}`.trim();

function listenAddress(listen: NginxDirective): string | null {
  const first = listen.args[0] ?? '';
  if (/^\d+$/.test(first)) return null;
  const address = first.replace(/:\d+$/, '');
  return address === '0.0.0.0' || address === '*' ? null : address;
}

const isTls = (body: readonly NginxDirective[]) =>
  body.some(
    (one) =>
      (one.name === 'listen' && one.args.includes('ssl')) ||
      one.name === 'ssl_certificate',
  );

/** A server that answers every request with a permanent redirect to https, in any of its spellings. */
function redirectsToHttps(body: readonly NginxDirective[]): boolean {
  const redirect = (one: NginxDirective) =>
    one.name === 'return' &&
    one.args[0] === '301' &&
    (one.args[1] ?? '').startsWith('https://');
  let redirects = false;
  for (const one of body) {
    if (
      ['listen', 'server_name', 'include', 'access_log', 'error_log'].includes(one.name)
    )
      continue;
    if (one.name === 'return' && one.args[0] === '404') continue;
    if (redirect(one)) redirects = true;
    else if (
      (one.name === 'if' || (one.name === 'location' && one.args.join(' ') === '/')) &&
      one.children?.length === 1 &&
      one.children[0] &&
      redirect(one.children[0])
    )
      redirects = true;
    else return false;
  }
  return redirects;
}

/** A location the site's own `serving` stands for, or why it does not. */
/** The properties of a site's serving a hand-written location can stand for. */
export type PredecessorServing = Pick<
  StaticServing,
  'cleanUrls' | 'immutablePrefixes' | 'notFoundPage'
>;

function locationExplained(
  location: NginxDirective,
  serving: PredecessorServing,
): boolean {
  const match = location.args.join(' ');
  const body = location.children ?? [];
  const only = (names: readonly string[]) =>
    body.every((one) => names.includes(one.name));
  const returns = body.find((one) => one.name === 'return');
  /* The not-found page served only as the answer to a 404: what `notFoundPage` renders. */
  if (
    serving.notFoundPage &&
    match === `= /${serving.notFoundPage}` &&
    only(['internal', 'root'])
  )
    return true;
  /* The two spellings of a clean address redirecting to it: what `cleanUrls` renders. */
  if (
    serving.cleanUrls &&
    returns?.args[0] === '301' &&
    only(['return']) &&
    (match.endsWith('.html$') || match === '= /index.html')
  )
    return true;
  /* Files named by their content, cached for good under a prefix the site declares. */
  const prefix = location.args.at(-1) ?? '';
  if (
    serving.immutablePrefixes.includes(prefix) &&
    only(['expires', 'add_header', 'try_files', 'root'])
  )
    return true;
  /* The pages themselves: the node resolves them with `try_files` in its own location. */
  if (
    (match === '/' || match === '= /') &&
    only(['try_files', 'add_header', 'root', 'index'])
  )
    return true;
  return false;
}

/** Read a hand-written vhost: what of it the node's fields carry, and what they do not. */
export function readPredecessor(input: {
  file: string;
  contents: string;
  domains: readonly string[];
  serving: PredecessorServing | null;
  included: IncludedFile;
  /** The node's scanner guard, which `route.logging` installs in every server it writes. */
  nodeSecuritySnippet: NginxDirective[] | null;
  /** The directory nginx resolves a relative path against (`nginxConfigurationPrefix`). */
  configurationPrefix: string;
}): PredecessorReading {
  const servers = nginxFileDirectives(input.contents, input.file)
    .filter((entry) => entry.depth === 0 && entry.directive.name === 'server')
    .map((entry) => entry.directive.children ?? [])
    .filter((body) =>
      body.some(
        (one) =>
          one.name === 'server_name' &&
          one.args.some((name) => input.domains.includes(name)),
      ),
    );
  const proposed: PredecessorReading['proposed'] = {
    redirectHttpToHttps: false,
    additionalListenAddresses: [],
    http2: false,
    serverIncludes: [],
    tlsIncludes: [],
  };
  const uncarried: string[] = [];
  let scannerGuard = false;
  let ownLogs = false;
  const prefix = input.configurationPrefix;
  const absolute = (file: string) =>
    path.isAbsolute(file) ? file : path.resolve(prefix, file);
  /* A guard is what it does: its directives without the logs, which `route.logging` writes itself. */
  const shape = (one: NginxDirective): unknown => [
    one.name,
    one.args,
    one.children?.map(shape) ?? null,
  ];
  const guard = (directives: NginxDirective[]) =>
    JSON.stringify(directives.filter((one) => one.name !== 'access_log').map(shape));
  const node = input.nodeSecuritySnippet ? guard(input.nodeSecuritySnippet) : null;
  for (const body of servers) {
    const tls = isTls(body);
    for (const listen of body.filter((one) => one.name === 'listen')) {
      const address = listenAddress(listen);
      if (address && !proposed.additionalListenAddresses.includes(address))
        proposed.additionalListenAddresses.push(address);
      if (listen.args.includes('http2')) proposed.http2 = true;
    }
    /* A plain server that only sends every request to https is the redirect; any other serves. */
    const redirect = !tls && redirectsToHttps(body);
    if (redirect) proposed.redirectHttpToHttps = true;
    for (const one of body) {
      if (one.name === 'include') {
        const file = absolute(one.args[0] ?? '');
        const contents = input.included(file);
        if (node !== null && contents !== null && guard(contents) === node) {
          scannerGuard = true;
          continue;
        }
        if (
          contents !== null &&
          contents.length > 0 &&
          contents.every((d) => d.name.startsWith('ssl_'))
        ) {
          if (!proposed.tlsIncludes.includes(file)) proposed.tlsIncludes.push(file);
          continue;
        }
        if (!proposed.serverIncludes.includes(file)) proposed.serverIncludes.push(file);
        continue;
      }
      if (one.name === 'access_log' || one.name === 'error_log') {
        if (one.args[0] !== 'off') ownLogs = true;
        continue;
      }
      if (redirect) continue;
      switch (one.name) {
        case 'listen':
        case 'server_name':
        case 'root':
        case 'ssl_certificate':
        case 'ssl_certificate_key':
        case 'http2':
          if (one.name === 'http2' && one.args[0] === 'on') proposed.http2 = true;
          continue;
        /* The node resolves a page by `try_files`, never by an index of the directory. */
        case 'index':
          continue;
        case 'error_page':
          if (
            input.serving?.notFoundPage &&
            one.args.length === 2 &&
            one.args[0] === '404' &&
            one.args[1] === `/${input.serving.notFoundPage}`
          )
            continue;
          break;
        case 'ssl_dhparam':
          proposed.sslDhparamFile = absolute(one.args[0] ?? '');
          continue;
        case 'client_max_body_size':
          proposed.clientMaxBodySize = one.args[0] ?? '';
          continue;
      }
      if (one.name.startsWith('gzip')) continue;
      if (one.name === 'location') {
        const match = one.args.join(' ');
        if (match.includes('.well-known')) {
          const root = one.children?.find((child) => child.name === 'root')?.args[0];
          if (root) proposed.acmeRoot = root;
          continue;
        }
        if (input.serving && locationExplained(one, input.serving)) continue;
      }
      uncarried.push(text(one));
    }
  }
  return { proposed, scannerGuard, ownLogs, uncarried };
}

/**
 * A hand-written vhost as `first-host` and the takeover both read it: its own text, the files it
 * includes as `nginx -T` printed them, and the node's scanner guard among them. Without the
 * printed configuration nothing it includes can be read.
 */
export async function readHandWrittenVhost(input: {
  file: string;
  effectiveText: string | null;
  domains: readonly string[];
  serving: PredecessorServing | null;
  nodeSecuritySnippetFile: string | null;
}): Promise<PredecessorReading> {
  const included: IncludedFile =
    input.effectiveText === null
      ? () => null
      : includedFromEffective(input.effectiveText);
  return readPredecessor({
    file: input.file,
    contents: await readFile(input.file, 'utf8'),
    domains: input.domains,
    serving: input.serving,
    included,
    nodeSecuritySnippet: input.nodeSecuritySnippetFile
      ? included(input.nodeSecuritySnippetFile)
      : null,
    configurationPrefix: nginxConfigurationPrefix(input.effectiveText),
  });
}

/**
 * Every way the node's fragment under this grant would do less than the vhost it replaces, as the
 * lines an operator reads. An empty list is parity.
 */
export function predecessorLosses(input: {
  reading: PredecessorReading;
  grant: NodeRouteDomainPolicy | null;
  /** The route declares the node's logging, and with it the node's guard against scanners. */
  routeLogging: boolean;
  /** The address the node's fragment listens on for the route's exposure: never a loss. */
  bindAddress: string | null;
}): string[] {
  const { proposed } = input.reading;
  const grant = input.grant;
  const accepted = new Set(grant?.predecessor?.acceptedLosses ?? []);
  const losses: string[] = [];
  if (proposed.redirectHttpToHttps && !grant?.redirectHttpToHttps)
    losses.push('the redirect of http to https (redirectHttpToHttps)');
  for (const address of proposed.additionalListenAddresses)
    if (
      address !== input.bindAddress &&
      !grant?.additionalListenAddresses.includes(address)
    )
      losses.push(`the listener on ${address} (additionalListenAddresses)`);
  if (proposed.http2 && !grant?.http2) losses.push('HTTP/2 (http2)');
  for (const file of proposed.tlsIncludes)
    if (!grant?.tlsIncludes.includes(file)) losses.push(`include ${file} (tlsIncludes)`);
  if (proposed.sslDhparamFile && grant?.sslDhparamFile !== proposed.sslDhparamFile)
    losses.push(`ssl_dhparam ${proposed.sslDhparamFile} (sslDhparamFile)`);
  for (const file of proposed.serverIncludes)
    if (!grant?.serverIncludes.includes(file))
      losses.push(`include ${file} (serverIncludes)`);
  if (
    proposed.clientMaxBodySize &&
    grant?.clientMaxBodySize !== proposed.clientMaxBodySize
  )
    losses.push(`client_max_body_size ${proposed.clientMaxBodySize} (clientMaxBodySize)`);
  if (proposed.acmeRoot && grant?.acme?.root !== proposed.acmeRoot)
    losses.push(`the ACME challenge from ${proposed.acmeRoot} (acme)`);
  if (input.reading.scannerGuard && !input.routeLogging)
    losses.push(
      "the node's guard against scanners and its logs (route.logging in the declaration)",
    );
  if (input.reading.ownLogs && !input.routeLogging)
    losses.push(
      'the access and error logs of the vhost (route.logging in the declaration)',
    );
  /* The entry to write is printed as it is written: the directive's text, nothing around it. */
  for (const directive of input.reading.uncarried)
    if (!accepted.has(directive))
      losses.push(
        `${directive} — no field carries it; predecessor.acceptedLosses: [${JSON.stringify(directive)}] takes it as lost, once every DevKit that reads this node's profile is 0.270.0 or newer`,
      );
  return losses;
}

/** The grant entry that keeps everything a vhost did that a field carries, with nothing of a proxy. */
export function proposedDomainPolicyEntry(input: {
  reading: PredecessorReading;
  identity: NodeRouteDomainPolicy['identity'];
  domains: readonly string[];
  predecessor: { file: string; sha256: string };
}): Record<string, unknown> {
  const { proposed } = input.reading;
  return {
    identity: input.identity,
    domains: input.domains,
    ...(proposed.redirectHttpToHttps ? { redirectHttpToHttps: true } : {}),
    ...(proposed.additionalListenAddresses.length
      ? { additionalListenAddresses: proposed.additionalListenAddresses }
      : {}),
    ...(proposed.http2 ? { http2: true } : {}),
    ...(proposed.serverIncludes.length
      ? { serverIncludes: proposed.serverIncludes }
      : {}),
    ...(proposed.tlsIncludes.length ? { tlsIncludes: proposed.tlsIncludes } : {}),
    ...(proposed.sslDhparamFile ? { sslDhparamFile: proposed.sslDhparamFile } : {}),
    ...(proposed.clientMaxBodySize
      ? { clientMaxBodySize: proposed.clientMaxBodySize }
      : {}),
    ...(proposed.acmeRoot ? { acme: { root: proposed.acmeRoot } } : {}),
    predecessor: input.predecessor,
  };
}

const DEFAULT_CONFIGURATION_PREFIX = '/etc/nginx';

/**
 * The directory nginx resolves a relative `include` or `ssl_dhparam` against: the one its main file
 * lies in, which `nginx -T` names first. Without that reading, the prefix of a packaged nginx.
 */
export function nginxConfigurationPrefix(effectiveText: string | null): string {
  const main = effectiveText
    ? /^# configuration file (\/[^\n]+):$/m.exec(effectiveText)?.[1]
    : undefined;
  return main ? path.dirname(main) : DEFAULT_CONFIGURATION_PREFIX;
}

/**
 * The top-level directives of a file as `nginx -T` printed it: its sections are the catalog of
 * every file the configuration includes, read with the same grammar as the rest.
 */
export function includedFromEffective(effectiveText: string): IncludedFile {
  return (file) => {
    const marker = `# configuration file ${file}:`;
    const start = effectiveText.indexOf(`${marker}\n`);
    if (start === -1) return null;
    const from = start + marker.length + 1;
    const next = effectiveText.indexOf('\n# configuration file ', from);
    const contents = effectiveText.slice(from, next === -1 ? undefined : next + 1);
    return nginxFileDirectives(contents, file)
      .filter((entry) => entry.depth === 0)
      .map((entry) => entry.directive);
  };
}
