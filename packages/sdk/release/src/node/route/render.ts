import path from 'node:path';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import { KebabIdentifierSchema } from '../../contract/primitives.ts';
import type { NodeRouteLoggingOwnership } from '../../contract/route-logging.ts';
import type { DeploymentRouteRole, RouteExposure } from '../../contract/routing.ts';
import {
  effectiveNginxServers,
  serverDestinations,
} from '../nginx/nginx-effective-logging.ts';
import {
  type NodeRouteDomainPolicy,
  NodeRouteDomainPolicySchema,
  routeLoggingIdentity,
  routeProxyUpstream,
} from './domain-policy.ts';
import { routeCertificateFiles } from './issued-certificate.ts';
import { renderRouteLogging } from './route-logging.ts';
import {
  type DeploymentRouteBinding,
  routeBindingDestination,
  type StaticRouteServing,
} from './schema.ts';

const SCHEME = 'http:';

/** Compose the loopback upstream without writing a literal host into core source. */
export function loopbackUpstream(host: string, port: number): string {
  return `${SCHEME}//${host}:${port}`;
}

/**
 * Exposure is a property of the deployment, not a string in a config file.
 *
 * `preview` defaults to `tailnet` because the cost of the two mistakes is not
 * symmetric: a preview nobody outside can reach is an inconvenience, a preview
 * the whole internet can reach is an incident.
 */
export function resolveRouteExposure(input: {
  environment: string;
  declared?: RouteExposure | null;
}): RouteExposure {
  if (input.declared) return input.declared;
  return input.environment === 'production' ? 'public' : 'tailnet';
}
/** Where the node installs one deployment's fragment. The declaration never chooses this. */
export function deploymentRouteFragmentFile(
  includeRoot: string,
  identity: ReleaseObservationIdentity,
  routeId: string,
): string {
  if (!path.isAbsolute(includeRoot)) {
    throw new Error('route include root must be absolute');
  }
  const name = [
    identity.projectId,
    identity.deploymentId,
    identity.environment,
    KebabIdentifierSchema.parse(routeId),
  ]
    .map((part) => encodeURIComponent(part))
    .join('__');
  return path.join(includeRoot, `${name}.conf`);
}

/** Reload is global; the release lock is taken per runtime root. This is the node's. */
export function nodeRouteReloadLockFile(stateRoot: string): string {
  if (!path.isAbsolute(stateRoot)) throw new Error('node state root must be absolute');
  return path.join(stateRoot, 'runtime', 'nginx-reload.lock');
}

/** What a browser may do with a file whose name is its content, and with every other file. */
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const REVALIDATED_CACHE = 'no-cache';

/**
 * The locations that serve one directory, from the four properties a declaration states.
 *
 * Every location that hands a request to a file names the directory itself and resolves the file
 * with `try_files`, which is how the node reads its own fragment back: a served directory is a
 * `root` beside a `try_files`. The directory is the deployment's release link, so the bytes change
 * when the link does and nginx is not told.
 *
 * A page has one address when `cleanUrls` is on: `/about` is answered from `about.html` or
 * `about/index.html`, and the two spellings a file name allows redirect to it. The redirects are
 * locations and not `if`: the page the server answers a missing address with is reached by name
 * (`@not-found`), so it never meets them.
 */
/**
 * Text is compressed on the way out, stated here and not left to the node's own configuration:
 * a hand-written site named its types, a stock nginx names none beyond HTML, and a stylesheet
 * that travels whole is the slowest thing on a first visit. HTML is compressed by `gzip on`
 * itself; media is already compressed and is left alone.
 */
const STATIC_COMPRESSION: readonly string[] = [
  '    gzip on;',
  '    gzip_vary on;',
  '    gzip_min_length 1024;',
  '    gzip_types text/css text/javascript application/javascript application/json application/manifest+json application/xml application/rss+xml image/svg+xml text/plain text/xml;',
];

function renderStaticLocations(serving: StaticRouteServing): string {
  const root = `        root ${serving.directory};\n`;
  const notFound = serving.notFoundPage ? '        error_page 404 @not-found;\n' : '';
  /*
   * A page is revalidated whatever the status, so a 404 of today is asked again tomorrow. A file
   * named after its content is kept only when it was served: the same header on a 404 would pin
   * the absence of an asset in a browser for a year, through the return that puts the asset back.
   */
  const cache = (value: string) =>
    `        add_header Cache-Control "${value}"${value === REVALIDATED_CACHE ? ' always' : ''};\n`;
  const page = serving.cleanUrls
    ? '        try_files $uri $uri.html $uri/index.html =404;\n'
    : '        try_files $uri $uri/index.html =404;\n';
  const immutable = serving.immutablePrefixes.map(
    (prefix) => `    location ^~ ${prefix} {
${root}${cache(IMMUTABLE_CACHE)}${notFound}        try_files $uri =404;
    }`,
  );
  const redirects = serving.cleanUrls
    ? [
        '    location ~ ^(?<devkit_page>.*/)index\\.html$ { return 301 $devkit_page$is_args$args; }',
        '    location ~ ^(?<devkit_page>.+)\\.html$ { return 301 $devkit_page$is_args$args; }',
      ]
    : [];
  const fallback = serving.notFoundPage
    ? [
        `    location @not-found {
${root}${cache(REVALIDATED_CACHE)}        try_files /${serving.notFoundPage} =404;
    }`,
      ]
    : [];
  return [
    /* The link is the release: a cache of open files would go on serving the one it was switched from. */
    '    open_file_cache off;',
    ...STATIC_COMPRESSION,
    ...immutable,
    ...redirects,
    `    location / {
${root}${cache(REVALIDATED_CACHE)}${notFound}${page}    }`,
    ...fallback,
  ].join('\n');
}

export function renderDeploymentRouteFragment(input: {
  identity: ReleaseObservationIdentity;
  role: DeploymentRouteRole;
  binding: DeploymentRouteBinding;
  exposure: RouteExposure;
  bindAddress: string;
  loggingOwnership?: NodeRouteLoggingOwnership;
  domainPolicy?: NodeRouteDomainPolicy;
  companions?: Array<{
    role: DeploymentRouteRole;
    binding: DeploymentRouteBinding;
    exposure: RouteExposure;
  }>;
}): { contents: string; sha256: string; upstream: string } {
  const upstream = routeBindingDestination(input.binding);
  const deployment = `${input.identity.projectId}/${input.identity.deploymentId}/${input.identity.environment}`;
  const certificate = routeCertificateFiles(input.role.tls, input.binding.domains);
  const tls =
    certificate.owner === 'none'
      ? ''
      : `    ssl_certificate ${certificate.certificateFile};\n    ssl_certificate_key ${certificate.keyFile};\n`;
  if (input.role.logging && !input.loggingOwnership)
    throw new Error('route logging requires node ownership');
  const logging =
    input.role.logging && input.loggingOwnership
      ? renderRouteLogging({
          identity: input.identity,
          routeId: routeLoggingIdentity({
            identity: input.identity,
            routeId: input.role.id,
            domains: input.binding.domains,
            domainPolicies: input.domainPolicy ? [input.domainPolicy] : undefined,
          }),
          policy: input.role.logging,
          ownership: input.loggingOwnership,
        })
      : null;
  const routes = [
    { role: input.role, binding: input.binding, exposure: input.exposure },
    ...(input.companions ?? []),
  ];
  const policy = input.domainPolicy
    ? NodeRouteDomainPolicySchema.parse(input.domainPolicy)
    : null;
  const domainsKey = (domains: string[]) => canonicalJson([...domains].sort());
  const paths = new Set<string>();
  for (const route of routes) {
    if (
      domainsKey(route.binding.domains) !== domainsKey(input.binding.domains) ||
      canonicalJson(route.binding.listeners) !== canonicalJson(input.binding.listeners) ||
      canonicalJson(route.role.tls) !== canonicalJson(input.role.tls) ||
      route.exposure !== input.exposure ||
      canonicalJson(route.role.logging ?? null) !==
        canonicalJson(input.role.logging ?? null)
    )
      throw new Error(
        'Routes sharing a domain must agree on listeners, TLS, exposure and logging',
      );
    if (paths.has(route.role.pathPrefix))
      throw new Error('Routes sharing a domain cannot repeat a location prefix');
    paths.add(route.role.pathPrefix);
  }
  if (
    policy &&
    (canonicalJson(policy.identity) !== canonicalJson(input.identity) ||
      domainsKey(policy.domains) !== domainsKey(input.binding.domains))
  )
    throw new Error('Domain policy does not own this deployment and domain set');
  if (policy?.redirectHttpToHttps && !input.binding.listeners.some((one) => one.tls))
    throw new Error('HTTPS redirect requires a declared TLS listener');
  if (policy?.redirectHttpToHttps && !input.binding.listeners.some((one) => !one.tls))
    throw new Error('HTTPS redirect requires a declared HTTP listener');
  if (
    (policy?.tlsIncludes.length || policy?.sslDhparamFile) &&
    input.role.tls.owner === 'none'
  )
    throw new Error('TLS policy requires declared certificate ownership');
  if (policy?.acme && paths.has('/.well-known/acme-challenge/'))
    throw new Error('An application location cannot replace the node ACME challenge');
  const serviceListeners = input.binding.listeners.filter(
    (one) => !policy?.redirectHttpToHttps || one.tls,
  );
  const addresses = [
    ...new Set([input.bindAddress, ...(policy?.additionalListenAddresses ?? [])]),
  ];
  const listen = (one: { port: number; tls: boolean }) =>
    addresses.map(
      (address) =>
        `    listen ${address}:${one.port}${one.tls ? ` ssl${policy?.http2 ? ' http2' : ''}` : ''};`,
    );
  const serviceListen = serviceListeners.flatMap(listen).join('\n');
  const includes = (files: string[]) =>
    files.map((file) => `    include ${file};`).join('\n');
  const locations = routes
    .map((route) => {
      if (route.binding.serving) {
        if (route.role.pathPrefix !== '/')
          throw new Error('A route that serves files owns its whole origin');
        return renderStaticLocations(route.binding.serving);
      }
      const proxy = policy?.proxyPolicies[route.role.id];
      const headers = proxy?.includes.length
        ? `${proxy.includes.map((file) => `        include ${file};`).join('\n')}\n`
        : `        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For ${policy?.forwardedFor === 'remote-address' ? '$remote_addr' : '$proxy_add_x_forwarded_for'};
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection ${policy?.connection === 'upgrade' ? 'upgrade' : '$http_connection'};
${policy?.proxyCacheBypass ? '        proxy_cache_bypass $http_upgrade;\n' : ''}`;
      const options = [
        ['proxy_connect_timeout', proxy?.connectTimeout],
        ['proxy_read_timeout', proxy?.readTimeout],
        ['proxy_send_timeout', proxy?.sendTimeout],
        [
          'proxy_buffering',
          proxy?.buffering === undefined ? undefined : proxy.buffering ? 'on' : 'off',
        ],
        ['proxy_max_temp_file_size', proxy?.maxTempFileSize],
      ]
        .filter(([, value]) => value !== undefined)
        .map(([name, value]) => `        ${name} ${value};\n`)
        .join('');
      return `    location ${route.role.pathPrefix} {
        proxy_pass ${routeProxyUpstream(route.binding, proxy)};
${headers}${options}    }`;
    })
    .join('\n');
  const acme = policy?.acme
    ? `    location ${policy.acme.match === 'well-known-regex' ? '~ /.well-known' : `${policy.acme.match === 'prefer-prefix' ? '^~ ' : ''}/.well-known/acme-challenge/`} { root ${policy.acme.root};${policy.acme.defaultType ? ` default_type ${policy.acme.defaultType};` : ''} }\n`
    : '';
  const redirect = policy?.redirectHttpToHttps
    ? `server {
${input.binding.listeners
  .filter((one) => !one.tls)
  .flatMap(listen)
  .join('\n')}
    server_name ${input.binding.domains.join(' ')};
${logging?.server ?? ''}
${includes(policy.serverIncludes)}
${policy.acme?.placement === 'service' ? '' : acme}    location / { return 301 https://$host$request_uri; }
}
`
    : '';
  const contents = `${logging?.http ?? ''}# stitchdevkit node route fragment — generated, do not edit
# deployment: ${deployment}
# route: ${routes.map((one) => one.role.id).join(', ')}
# exposure: ${input.exposure}
${redirect}server {
${serviceListen}
    server_name ${input.binding.domains.join(' ')};
${tls}${logging?.server ?? ''}
${includes(policy?.serverIncludes ?? [])}
${includes(policy?.tlsIncludes ?? [])}
${policy?.sslDhparamFile ? `    ssl_dhparam ${policy.sslDhparamFile};\n` : ''}${policy?.clientMaxBodySize ? `    client_max_body_size ${policy.clientMaxBodySize};\n` : ''}${policy?.acme?.placement === 'redirect' ? '' : acme}${locations}
}
`;
  return {
    contents,
    sha256: sha256Hex(contents),
    upstream,
  };
}

/**
 * Read our own bytes back with the grammar that reads the machine.
 *
 * `serving` is allowed to mean "listening to what was declared" only because
 * this check exists: the fragment must parse into exactly the domains,
 * listeners and upstream it claims, before anything is installed.
 */
export function verifyDeploymentRouteFragment(
  contents: string,
  expectation: {
    domains: string[];
    listeners: Array<{ port: number; tls: boolean }>;
    upstream: string;
    upstreams?: string[];
    httpRedirect?: boolean;
  },
): { ok: true } | { ok: false; reasons: string[] } {
  const servers = effectiveNginxServers(contents);
  const reasons: string[] = [];
  if (servers.length !== (expectation.httpRedirect ? 2 : 1)) {
    return {
      ok: false,
      reasons: [`unexpected server block count: ${servers.length}`],
    };
  }
  /* A fragment of files is read by the directory it serves, a proxied one by its upstreams. */
  const servesFiles = expectation.upstream.startsWith('file://');
  const destinationsOf = (one: (typeof servers)[number]) =>
    servesFiles ? serverDestinations(one) : one.upstreams;
  const server = servers.find((one) => destinationsOf(one).length > 0);
  if (!server) return { ok: false, reasons: ['fragment parsed into no server block'] };
  const expectedDomains = [...expectation.domains].sort();
  if (canonicalJson(server.domains) !== canonicalJson(expectedDomains)) {
    reasons.push(
      `server_name ${server.domains.join(' ')} is not ${expectedDomains.join(' ')}`,
    );
  }
  const key = (entry: { port: number; tls: boolean }) => `${entry.port}:${entry.tls}`;
  const parsedListeners = servers
    .flatMap((one) => one.listeners)
    .map(key)
    .sort()
    .join('|');
  const expectedListeners = expectation.listeners.map(key).sort().join('|');
  if (parsedListeners !== expectedListeners) {
    reasons.push(`listen ${parsedListeners} is not ${expectedListeners}`);
  }
  const expectedUpstreams = [
    ...new Set(expectation.upstreams ?? [expectation.upstream]),
  ].sort();
  const destinations = [...destinationsOf(server)].sort();
  if (canonicalJson(destinations) !== canonicalJson(expectedUpstreams)) {
    reasons.push(
      `the server answers from ${destinations.join(', ')}, not ${expectation.upstream}`,
    );
  }
  for (const one of servers) {
    if (canonicalJson(one.domains) !== canonicalJson(expectedDomains))
      reasons.push('domain mismatch in a composed server');
    if (
      destinationsOf(one).length === 0 &&
      (!expectation.httpRedirect ||
        !one.directives.some(
          (d) =>
            d.name === 'location' &&
            d.children?.some(
              (child) =>
                child.name === 'return' &&
                child.args.join(' ') === '301 https://$host$request_uri',
            ),
        ))
    )
      reasons.push('HTTP server lacks its declared HTTPS redirect');
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}
