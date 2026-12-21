import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { explainSwitchTraffic } from '../src/adapters/systemd-switch-explain.ts';
import type { OverlapSwitchRole } from '../src/adapters/systemd-switch-roles.ts';
import {
  assertRoutedThroughSwitch,
  routesThroughSwitch,
} from '../src/adapters/systemd-switch-routed.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  DEPLOYMENT_TRAFFIC_READ_V1,
  DEPLOYMENT_TRAFFIC_READ_V2,
  readThisNodeDeploymentTraffic,
} from '../src/deployment/deployment-traffic.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import { inspectTrafficSwitchNode } from '../src/traffic-switch/node-inspect.ts';
import {
  TRAFFIC_SWITCH_POLICY_SCHEMA,
  trafficSwitchNodeLayout,
} from '../src/traffic-switch/node-layout.ts';
import {
  memoizedEffectiveNginx,
  projectOwnedRoutesThroughSwitch,
  safeEffectiveNginx,
} from '../src/traffic-switch/node-nginx-routes.ts';
import { readExpectedSwitchServices } from '../src/traffic-switch/node-services.ts';
import { askNodeDeploymentTraffic } from '../src/transports/node-ask.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  HandoffSystemdDriver,
  makeHandoffProject,
} from './fixtures/systemd-handoff-fixture.ts';
import { switchInMemory } from './fixtures/traffic-switch-in-memory.ts';

const roots = temporaryRoots();
const LISTEN = '127.0.0.1:8080';
const IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'storefront',
  deploymentId: 'primary',
  environment: 'stage',
};
const HTTP_PROBE: { kind: 'http'; url: string; timeoutMs: number } = {
  kind: 'http',
  url: 'http://127.0.0.1:4000/ready',
  timeoutMs: 2_000,
};

function wrapNginx(inner: string): string {
  return `# configuration file /etc/nginx/nginx.conf:\nhttp {\n${inner}\n}\n`;
}

describe('project-owned nginx vhosts behind devkit-switch', () => {
  test('projectOwnedRoutesThroughSwitch enforces nginx inheritance, prefix preservation, and redirect rules', () => {
    const valid = wrapNginx(`
      upstream local_switch {
        server 127.0.0.1:8080;
        keepalive 32;
      }
      server {
        listen 443 ssl;
        server_name APP.EXAMPLE.INVALID;
        location / {
          proxy_pass http://127.0.0.1:8080;
          proxy_http_version 1.1;
          proxy_set_header Host $host;
        }
        location ~ ^/og-image {
          proxy_pass http://local_switch;
          proxy_http_version 1.1;
          proxy_set_header Host $http_host;
        }
        location /static/ {
          alias /var/www/static/;
        }
      }
      server {
        if ($host = app.example.invalid) {
          return 301 https://$host$request_uri;
        }
        listen 80;
        server_name app.example.invalid;
        return 404;
      }
    `);
    expect([
      ...projectOwnedRoutesThroughSwitch({
        effectiveText: valid,
        listen: LISTEN,
        routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
      }),
    ]).toEqual(['web']);

    /* Inherited from http block when location sets no proxy_set_header. */
    const inherited = wrapNginx(`
      proxy_http_version 1.1;
      proxy_set_header Host $host;
      server {
        listen 80;
        server_name app.example.invalid;
        location / {
          proxy_pass http://127.0.0.1:8080;
        }
      }
    `);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: inherited,
        listen: LISTEN,
        routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
      }).has('web'),
    ).toBe(true);

    /* Negative control: inner proxy_set_header drops outer Host header in nginx. */
    const droppedHost = wrapNginx(`
      server {
        listen 443 ssl;
        server_name app.example.invalid;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        location / {
          proxy_pass http://127.0.0.1:8080;
          proxy_set_header X-Real-IP $remote_addr;
        }
      }
    `);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: droppedHost,
        listen: LISTEN,
        routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
      }).size,
    ).toBe(0);

    /* Negative control: invalid Host value ($proxy_host or empty string). */
    for (const badHost of ['$proxy_host', '""', 'other.example.invalid']) {
      const cfg = wrapNginx(`
        server {
          listen 443 ssl;
          server_name app.example.invalid;
          location / {
            proxy_pass http://127.0.0.1:8080;
            proxy_http_version 1.1;
            proxy_set_header Host ${badHost};
          }
        }
      `);
      expect(
        projectOwnedRoutesThroughSwitch({
          effectiveText: cfg,
          listen: LISTEN,
          routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
        }).size,
      ).toBe(0);
    }

    /* Negative control: non-root prefix stripped by trailing slash URI in proxy_pass. */
    const strippedPrefix = wrapNginx(`
      server {
        listen 443 ssl;
        server_name app.example.invalid;
        location /api/ {
          proxy_pass http://127.0.0.1:8080/;
          proxy_http_version 1.1;
          proxy_set_header Host $host;
        }
      }
    `);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: strippedPrefix,
        listen: LISTEN,
        routes: [{ id: 'api', domains: ['app.example.invalid'], pathPrefix: '/api' }],
      }).size,
    ).toBe(0);

    /* Non-root prefix without URI suffix succeeds. */
    const keptPrefix = wrapNginx(`
      server {
        listen 443 ssl;
        server_name app.example.invalid;
        location /api/ {
          proxy_pass http://127.0.0.1:8080;
          proxy_http_version 1.1;
          proxy_set_header Host $host;
        }
      }
    `);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: keptPrefix,
        listen: LISTEN,
        routes: [{ id: 'api', domains: ['app.example.invalid'], pathPrefix: '/api' }],
      }).has('api'),
    ).toBe(true);

    /* Negative control: exact location `= /api` alone does not cover `/api/*` subpaths. */
    const exactOnlyPrefix = wrapNginx(`
      server {
        listen 443 ssl;
        server_name app.example.invalid;
        location = /api {
          proxy_pass http://127.0.0.1:8080;
          proxy_http_version 1.1;
          proxy_set_header Host $host;
        }
        location / {
          proxy_pass http://127.0.0.1:3000;
          proxy_http_version 1.1;
          proxy_set_header Host $host;
        }
      }
    `);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: exactOnlyPrefix,
        listen: LISTEN,
        routes: [{ id: 'api', domains: ['app.example.invalid'], pathPrefix: '/api' }],
      }).size,
    ).toBe(0);

    /* Negative control: overlapping cache/regex location still points at app port. */
    const leakedCacheLocation = wrapNginx(`
      server {
        listen 443 ssl;
        server_name app.example.invalid;
        location / {
          proxy_pass http://127.0.0.1:8080;
          proxy_http_version 1.1;
          proxy_set_header Host $host;
        }
        location ~ ^/og-image {
          proxy_pass http://127.0.0.1:3295;
          proxy_http_version 1.1;
          proxy_set_header Host $host;
        }
      }
    `);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: leakedCacheLocation,
        listen: LISTEN,
        routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
      }).size,
    ).toBe(0);

    /* Literal domain Host accepted; duplicate Host header with foreign host rejected. */
    const literalHost = wrapNginx(
      'server { listen 443 ssl; server_name app.example.invalid; location / { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host app.example.invalid; } }',
    );
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: literalHost,
        listen: LISTEN,
        routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
      }).has('web'),
    ).toBe(true);
    const duplicateHost = wrapNginx(
      'server { listen 443 ssl; server_name app.example.invalid; location / { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; proxy_set_header Host evil.example.invalid; } }',
    );
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: duplicateHost,
        listen: LISTEN,
        routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
      }).size,
    ).toBe(0);

    /* ^~ never suppresses named @ locations, and suppresses regex only without a longer plain subprefix. */
    const preferWithLeakedNamed = wrapNginx(`
      server {
        listen 443 ssl;
        server_name app.example.invalid;
        location ^~ /api/ { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; error_page 502 = @legacy; }
        location @legacy { proxy_pass http://127.0.0.1:4000; proxy_http_version 1.1; proxy_set_header Host $host; }
      }
    `);
    const preferWithLongerPlainAndRegex = wrapNginx(`
      server {
        listen 443 ssl;
        server_name app.example.invalid;
        location ^~ /api/ { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; }
        location /api/v1/ { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; }
        location ~ \\.json$ { proxy_pass http://127.0.0.1:4000; proxy_http_version 1.1; proxy_set_header Host $host; }
      }
    `);
    const preferWithoutLongerPlain = wrapNginx(`
      server {
        listen 443 ssl;
        server_name app.example.invalid;
        location ^~ /api/ { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; }
        location ~ \\.json$ { proxy_pass http://127.0.0.1:4000; proxy_http_version 1.1; proxy_set_header Host $host; }
      }
    `);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: preferWithLeakedNamed,
        listen: LISTEN,
        routes: [{ id: 'api', domains: ['app.example.invalid'], pathPrefix: '/api' }],
      }).size,
    ).toBe(0);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: preferWithLongerPlainAndRegex,
        listen: LISTEN,
        routes: [{ id: 'api', domains: ['app.example.invalid'], pathPrefix: '/api' }],
      }).size,
    ).toBe(0);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: preferWithoutLongerPlain,
        listen: LISTEN,
        routes: [{ id: 'api', domains: ['app.example.invalid'], pathPrefix: '/api' }],
      }).has('api'),
    ).toBe(true);

    /* Exact URI preservation (trailing slash, subprefix, exact location, internal rewrite). */
    for (const badApi of [
      'location /api/ { proxy_pass http://127.0.0.1:8080/api; proxy_http_version 1.1; proxy_set_header Host $host; }',
      'location /api { proxy_pass http://127.0.0.1:8080/api/; proxy_http_version 1.1; proxy_set_header Host $host; }',
      'location /api/ { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; } location /api/v2/ { proxy_pass http://127.0.0.1:8080/api/; proxy_http_version 1.1; proxy_set_header Host $host; }',
      'location /api/ { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; } location = /api/foo { proxy_pass http://127.0.0.1:8080/api; proxy_http_version 1.1; proxy_set_header Host $host; }',
      'location /api/ { rewrite ^/api/(.*)$ /$1 break; proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; }',
    ]) {
      expect(
        projectOwnedRoutesThroughSwitch({
          effectiveText: wrapNginx(
            `server { listen 443 ssl; server_name app.example.invalid; ${badApi} }`,
          ),
          listen: LISTEN,
          routes: [{ id: 'api', domains: ['app.example.invalid'], pathPrefix: '/api' }],
        }).size,
      ).toBe(0);
    }
    const permanentRewriteOk = wrapNginx(
      'server { listen 443 ssl; server_name app.example.invalid; location /api/ { rewrite ^/api/old$ /api/new permanent; proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; } }',
    );
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: permanentRewriteOk,
        listen: LISTEN,
        routes: [{ id: 'api', domains: ['app.example.invalid'], pathPrefix: '/api' }],
      }).has('api'),
    ).toBe(true);

    /* Root pathPrefix requires proxy_pass in location / or clean try_files fallback to verified @named. */
    const rootReturn503WithApi = wrapNginx(`
      server {
        listen 443 ssl;
        server_name app.example.invalid;
        location / { return 503; }
        location /api/ { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; }
      }
    `);
    const rootTryFilesNamed = wrapNginx(`
      server {
        listen 443 ssl;
        server_name app.example.invalid;
        location / { try_files $uri @app; }
        location @app { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; }
      }
    `);
    const rootTryFilesBlocked = wrapNginx(`
      server {
        listen 443 ssl;
        server_name app.example.invalid;
        location / { try_files $uri @app; return 503; }
        location @app { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; }
      }
    `);
    const rootSubpathUri = wrapNginx(
      'server { listen 443 ssl; server_name app.example.invalid; location / { proxy_pass http://127.0.0.1:8080/sub/; proxy_http_version 1.1; proxy_set_header Host $host; } }',
    );
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: rootReturn503WithApi,
        listen: LISTEN,
        routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
      }).size,
    ).toBe(0);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: rootTryFilesNamed,
        listen: LISTEN,
        routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
      }).has('web'),
    ).toBe(true);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: rootTryFilesBlocked,
        listen: LISTEN,
        routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
      }).size,
    ).toBe(0);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: rootSubpathUri,
        listen: LISTEN,
        routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
      }).size,
    ).toBe(0);

    /* Redirect-only HTTP server: ACME challenge root is allowed; non-ACME root or rewrite-only redirect fails closed. */
    const tlsServer =
      'server { listen 443 ssl; server_name app.example.invalid; location / { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; } }';
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: wrapNginx(
          `${tlsServer} server { listen 80; server_name app.example.invalid; location /.well-known/acme-challenge/ { root /var/www/certbot; } location / { return 301 https://$host$request_uri; } }`,
        ),
        listen: LISTEN,
        routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
      }).has('web'),
    ).toBe(true);
    for (const badHttp of [
      'server { listen 80; server_name app.example.invalid; location / { root /var/www; } location /old { return 301 https://app.example.invalid/new; } }',
      'server { listen 80; server_name app.example.invalid; rewrite ^ https://$host$request_uri permanent; }',
    ]) {
      expect(
        projectOwnedRoutesThroughSwitch({
          effectiveText: wrapNginx(`${tlsServer} ${badHttp}`),
          listen: LISTEN,
          routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
        }).size,
      ).toBe(0);
    }

    /*
     * A second name redirected to the primary one over TLS (`www` → bare domain) never reaches a
     * process: the route is judged by the name that serves. Negative controls: the same name
     * proxying straight to the process keeps the route outside the switch, and a route whose every
     * name only redirects is served by nothing, so it is not through the switch either.
     */
    const primaryThroughSwitch =
      'server { listen 443 ssl; server_name app.example.invalid; location / { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; } }';
    const routeOf = (domains: string[]) => [{ id: 'web', domains, pathPrefix: '/' }];
    for (const redirect of [
      'return 301 https://app.example.invalid$request_uri;',
      'return 308 $scheme://app.example.invalid$request_uri;',
    ])
      expect(
        projectOwnedRoutesThroughSwitch({
          effectiveText: wrapNginx(
            `${primaryThroughSwitch} server { server_name www.app.example.invalid; ${redirect} listen 443 ssl; }`,
          ),
          listen: LISTEN,
          routes: routeOf(['app.example.invalid', 'www.app.example.invalid']),
        }).has('web'),
      ).toBe(true);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: wrapNginx(
          `${primaryThroughSwitch} server { listen 443 ssl; server_name www.app.example.invalid; location / { proxy_pass http://127.0.0.1:3000; proxy_http_version 1.1; proxy_set_header Host $host; } }`,
        ),
        listen: LISTEN,
        routes: routeOf(['app.example.invalid', 'www.app.example.invalid']),
      }).size,
    ).toBe(0);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: wrapNginx(
          'server { listen 443 ssl; server_name www.app.example.invalid; return 301 https://app.example.invalid$request_uri; }',
        ),
        listen: LISTEN,
        routes: routeOf(['www.app.example.invalid']),
      }).size,
    ).toBe(0);

    /* Negative control: TLS return 503 block is not ignored as a redirect-only server. */
    const maintenanceTls = wrapNginx(`
      server {
        listen 443 ssl;
        server_name app.example.invalid;
        return 503;
      }
    `);
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: maintenanceTls,
        listen: LISTEN,
        routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
      }).size,
    ).toBe(0);

    /* Negative control: malformed nginx dump fails closed without throwing. */
    expect(
      projectOwnedRoutesThroughSwitch({
        effectiveText: 'http { server { server_name "unclosed; } }',
        listen: LISTEN,
        routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
      }).size,
    ).toBe(0);
  });

  test('routes.json stays authoritative and safeEffectiveNginx fails closed on missing nginx', async () => {
    expect(
      await safeEffectiveNginx(async () => {
        throw new Error('CommandStartError: nginx missing');
      }),
    ).toEqual({ status: 'unavailable' });

    const validNginx = wrapNginx(`
      server {
        listen 443 ssl;
        server_name app.example.invalid;
        location / {
          proxy_pass http://127.0.0.1:8080;
          proxy_http_version 1.1;
          proxy_set_header Host $host;
        }
      }
    `);
    let nginxCalls = 0;
    const through = await routesThroughSwitch({
      identity: IDENTITY,
      listen: LISTEN,
      installed: async () => [
        { identity: IDENTITY, routeId: 'web', upstream: 'http://127.0.0.1:3295' },
      ],
      routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
      effectiveNginx: async () => {
        nginxCalls += 1;
        return { status: 'ok', text: validNginx };
      },
    });
    expect(through.size).toBe(0);
    expect(nginxCalls).toBe(0);
  });

  test('explain --node v2 distinguishes project-owned, node-managed, and mixed routes, and askNodeDeploymentTraffic falls back to v1', async () => {
    const dir = await roots('explain-v2-');
    const driver = new HandoffSystemdDriver();
    const zeroDowntime: { targetBindingStrategy: 'zero-downtime' } = {
      targetBindingStrategy: 'zero-downtime',
    };
    const project = {
      ...makeHandoffProject(dir, driver, undefined, {
        probe: HTTP_PROBE,
        routes: [
          { id: 'api', targetId: 'api' },
          { id: 'web', targetId: 'web' },
        ],
      }),
      processActivation: zeroDowntime,
    };
    const runtime = {
      processes: Object.fromEntries(
        Object.entries(project.processSupervisor.runtimeBindings?.processes ?? {}).filter(
          ([name]) => name !== 'worker',
        ),
      ),
    };

    const projectOnlyRead = await readThisNodeDeploymentTraffic({
      identity: IDENTITY,
      targetRoot: dir,
      schema: DEPLOYMENT_TRAFFIC_READ_V2,
      observe: async () => ({
        status: 'answering',
        listen: LISTEN,
        version: '0.317.0',
        services: [
          'zero-downtime-systemd-primary-production-api',
          'zero-downtime-systemd-primary-production-web',
        ],
      }),
      installed: async () => [],
      routes: [
        { id: 'api', domains: ['api.example.invalid'], pathPrefix: '/' },
        { id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' },
      ],
      effectiveNginx: async () => ({
        status: 'ok',
        text: wrapNginx(`
          server {
            listen 443 ssl;
            server_name api.example.invalid app.example.invalid;
            location / {
              proxy_pass http://127.0.0.1:4000;
              proxy_http_version 1.1;
              proxy_set_header Host $host;
            }
          }
        `),
      }),
    });
    expect(projectOnlyRead.schema).toBe(DEPLOYMENT_TRAFFIC_READ_V2);
    const explained = explainSwitchTraffic({
      project,
      runtime,
      node: { status: 'answered', read: projectOnlyRead },
    });
    expect(explained.release).toBe('refused');
    expect(explained.refusal?.code).toBe('traffic-switch-routes-not-behind-switch');
    expect(explained.refusal?.detail).toContain('no domain grant');
    expect(explained.refusal?.detail).toContain('point your nginx vhost proxy_pass');
    expect(explained.refusal?.detail).not.toContain('first release once');

    const disruptiveExplained = explainSwitchTraffic({
      project: { ...project, processActivation: { targetBindingStrategy: 'disruptive' } },
      runtime,
      node: { status: 'answered', read: projectOnlyRead },
    });
    expect(disruptiveExplained.release).toBe('restarts-direct');

    /* Mixed deployment: one node-managed route and one project-owned route both missing. */
    const mixedRead = await readThisNodeDeploymentTraffic({
      identity: IDENTITY,
      targetRoot: dir,
      schema: DEPLOYMENT_TRAFFIC_READ_V2,
      observe: async () => ({
        status: 'answering',
        listen: LISTEN,
        version: '0.317.0',
        services: [],
      }),
      installed: async () => [
        { identity: IDENTITY, routeId: 'api', upstream: 'http://127.0.0.1:4000' },
      ],
      routes: [
        { id: 'api', domains: ['api.example.invalid'], pathPrefix: '/' },
        { id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' },
      ],
      effectiveNginx: async () => ({
        status: 'ok',
        text: wrapNginx(
          'server { listen 443 ssl; server_name app.example.invalid; location / { proxy_pass http://127.0.0.1:3000; proxy_http_version 1.1; proxy_set_header Host $host; } }',
        ),
      }),
    });
    const mixedExplained = explainSwitchTraffic({
      project,
      runtime,
      node: { status: 'answered', read: mixedRead },
    });
    /* A zero-downtime release restarts once: it puts the node-managed route behind the switch and registers the project's service. */
    expect(mixedExplained.release).toBe('puts-routes-behind-switch');
    expect(mixedExplained.refusal).toBeNull();
    expect(mixedExplained.detail).toContain(
      'restarts its processes once instead of moving them (disruptive), which puts api behind it and registers zero-downtime-systemd-primary-production-web in it; then, for web, this node holds no domain grant for web',
    );
    expect(mixedExplained.detail).toContain('point your nginx vhost proxy_pass');

    /*
     * The first zero-downtime release onto a switch that holds none of the project's services: it
     * restarts once and registers them, instead of asking the project to declare `disruptive` for
     * one release and back. Once they are held, only the vhost is left and the refusal names it.
     */
    const unregisteredRead = await readThisNodeDeploymentTraffic({
      identity: IDENTITY,
      targetRoot: dir,
      schema: DEPLOYMENT_TRAFFIC_READ_V2,
      observe: async () => ({
        status: 'answering',
        listen: LISTEN,
        version: '0.317.0',
        services: [],
      }),
      installed: async () => [],
      routes: [
        { id: 'api', domains: ['api.example.invalid'], pathPrefix: '/' },
        { id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' },
      ],
      effectiveNginx: async () => ({
        status: 'ok',
        text: wrapNginx(
          'server { listen 443 ssl; server_name api.example.invalid app.example.invalid; location / { proxy_pass http://127.0.0.1:4000; proxy_http_version 1.1; proxy_set_header Host $host; } }',
        ),
      }),
    });
    const firstRelease = explainSwitchTraffic({
      project,
      runtime,
      node: { status: 'answered', read: unregisteredRead },
    });
    expect(firstRelease.release).toBe('restarts-direct');
    expect(firstRelease.refusal).toBeNull();
    expect(firstRelease.detail).toContain(
      'registers zero-downtime-systemd-primary-production-api, zero-downtime-systemd-primary-production-web in it; then, for api, web, this node holds no domain grant',
    );
    expect(firstRelease.detail).toContain('the next release moves without interruption');

    /* v1 fallback when an older node rejects --trafficSchema (exit 2, empty stdout, 0.316.0 text). */
    const fakeSsh = path.join(dir, 'fake-ssh');
    await writeFile(
      fakeSsh,
      [
        '#!/usr/bin/env bash',
        'if [[ "$*" == *"--trafficSchema"* ]]; then',
        '  echo \'apps: Unknown option "--trafficSchema"\' >&2',
        '  exit 2',
        'fi',
        `printf '%s\\n' '${JSON.stringify({ schema: DEPLOYMENT_TRAFFIC_READ_V1, identity: IDENTITY, switch: { status: 'answering', listen: LISTEN, version: '0.316.0', services: [] }, routesThroughSwitch: [] })}'`,
      ].join('\n'),
    );
    await chmod(fakeSsh, 0o755);
    const fallback = await askNodeDeploymentTraffic({
      identity: IDENTITY,
      node: { mode: 'ssh', sshHost: 'node.example.invalid' },
      cwd: dir,
      ssh: fakeSsh,
    });
    expect(fallback.schema).toBe(DEPLOYMENT_TRAFFIC_READ_V1);

    /* Negative controls: JSON refusal, SSH exit 255, or unrelated unknown option must NOT fall back to v1 (retry would succeed). */
    const v1Payload = JSON.stringify({
      schema: DEPLOYMENT_TRAFFIC_READ_V1,
      identity: IDENTITY,
      switch: { status: 'answering', listen: LISTEN, version: '0.316.0', services: [] },
      routesThroughSwitch: [],
    });
    for (const script of [
      'printf \'{"error":"node-profile-missing","details":{"message":"missing"}}\\n\'; exit 2',
      'echo \'apps: Unknown option "--trafficSchema"\' >&2; exit 255',
      'echo \'apps: Unknown option "--bogus"\' >&2; exit 2',
    ]) {
      await writeFile(
        fakeSsh,
        [
          '#!/usr/bin/env bash',
          'if [[ "$*" == *"--trafficSchema"* ]]; then',
          `  ${script}`,
          'fi',
          `printf '%s\\n' '${v1Payload}'`,
        ].join('\n'),
      );
      await chmod(fakeSsh, 0o755);
      await expect(
        askNodeDeploymentTraffic({
          identity: IDENTITY,
          node: { mode: 'ssh', sshHost: 'node.example.invalid' },
          cwd: dir,
          ssh: fakeSsh,
        }),
      ).rejects.toMatchObject({ code: 'node-unanswered' });
    }

    /* Before the first release the switch holds none of the services: the release restarts once and registers them. */
    const preFirstExplained = explainSwitchTraffic({
      project,
      runtime,
      node: {
        status: 'answered',
        read: {
          schema: DEPLOYMENT_TRAFFIC_READ_V2,
          identity: IDENTITY,
          switch: {
            status: 'answering',
            listen: LISTEN,
            version: '0.317.0',
            services: [],
          },
          routesThroughSwitch: [],
          routeWriters: {},
          hasNodeRouteGrants: false,
          devBuild: false,
        },
      },
    });
    expect(preFirstExplained.release).toBe('restarts-direct');
    expect(preFirstExplained.refusal).toBeNull();
    expect(preFirstExplained.detail).toContain('no domain grant');
    expect(preFirstExplained.detail).toContain('restarts its processes once');

    expect(
      (
        await routesThroughSwitch({
          identity: IDENTITY,
          listen: LISTEN,
          installed: async () => [],
          routes: [{ id: 'web', domains: ['app.example.invalid'], pathPrefix: '/' }],
          includeRoot: '/etc/nginx/conf.d',
          domainPolicies: [
            NodeRouteDomainPolicySchema.parse({
              identity: IDENTITY,
              domains: ['app.example.invalid'],
            }),
          ],
          effectiveNginx: async () => ({
            status: 'ok',
            text: wrapNginx(
              'server { listen 443 ssl; server_name app.example.invalid; location / { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; } }',
            ),
          }),
        })
      ).size,
    ).toBe(0);

    /* assertRoutedThroughSwitch accepts switched project-owned vhost and refuses direct port. */
    const { client } = switchInMemory({
      'storefront-primary-stage-api': '127.0.0.1:4000',
    });
    const role: OverlapSwitchRole = {
      mode: 'overlap',
      routeId: 'api',
      standbyUnit: 'api-standby.service',
      standbySha256: '0'.repeat(64),
      standbyPorts: { API_PORT: '4001' },
      service: {
        name: 'storefront-primary-stage-api',
        process: 'api',
        host: '127.0.0.1',
        canonicalPort: 4000,
        standbyPort: 4001,
        hosts: ['api.example.invalid'],
        pathPrefix: '/',
        healthPath: '/ready',
      },
    };
    const processContext = {
      project: boundReleaseProject({
        ...project,
        runtimeRoot: dir,
        id: IDENTITY.projectId,
        deployment: {
          deploymentId: IDENTITY.deploymentId,
          environment: IDENTITY.environment,
        },
      }),
      sha: 'a'.repeat(40),
      releaseRoot: path.join(dir, 'releases', 'a'.repeat(40)),
      currentLink: path.join(dir, 'current'),
      stateRoot: path.join(dir, 'state'),
    };
    await expect(
      assertRoutedThroughSwitch({
        client,
        roles: [role],
        process: processContext,
        installed: async () => [],
        ownershipKnown: true,
        includeRoot: null,
        effectiveNginx: async () => ({
          status: 'ok',
          text: wrapNginx(
            'server { listen 443 ssl; server_name api.example.invalid; location / { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; } }',
          ),
        }),
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertRoutedThroughSwitch({
        client,
        roles: [role],
        process: processContext,
        installed: async () => [],
        ownershipKnown: true,
        includeRoot: null,
        effectiveNginx: async () => ({
          status: 'ok',
          text: wrapNginx(
            'server { listen 443 ssl; server_name api.example.invalid; location / { proxy_pass http://127.0.0.1:4000; proxy_http_version 1.1; proxy_set_header Host $host; } }',
          ),
        }),
      }),
    ).rejects.toThrow('no domain grant');
  });

  test('readExpectedSwitchServices and inspectTrafficSwitchNode include verified project-owned routes with at most one nginx read', async () => {
    const dir = await roots.shortRoot('doc-vhost-');
    await mkdir(path.join(dir, 'runtime'), { recursive: true });
    await writeFile(
      path.join(dir, 'catalog.json'),
      JSON.stringify({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [
          {
            identity: IDENTITY,
            runtimeRoot: '/srv/storefront-stage',
            registeredAt: '2026-12-16T00:00:00.000Z',
            targets: [
              {
                id: 'web',
                kind: 'systemd',
                unit: 'storefront-stage-web.service',
                lifecycle: 'continuous',
                criticality: 'critical',
                probes: [],
                resourceBudget: { memoryMb: 128, cpuPercent: 25 },
              },
            ],
            routes: [
              {
                id: 'web',
                targetId: 'web',
                domains: ['app.example.invalid'],
                pathPrefix: '/',
                listeners: [{ port: 443, tls: true }],
                exposure: 'public',
                tls: { owner: 'none' },
                upstream: 'http://127.0.0.1:3295',
              },
            ],
            releases: [],
          },
        ],
      }),
    );
    let calls = 0;
    const effectiveNginx = memoizedEffectiveNginx(async () => {
      calls += 1;
      return {
        status: 'ok',
        text: wrapNginx(
          'server { listen 443 ssl; server_name app.example.invalid; location / { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; } }',
        ),
      };
    });
    const services = await readExpectedSwitchServices({
      stateRoot: dir,
      listen: LISTEN,
      includeRoot: null,
      effectiveNginx,
    });
    expect(services).toMatchObject([
      {
        name: 'storefront-primary-stage-web',
        route: 'web',
        target: '127.0.0.1:3295',
        upstreamAlias: null,
      },
    ]);
    const baseLayout = trafficSwitchNodeLayout({ targetRoot: dir });
    const layout = { ...baseLayout, controlSocket: path.join(dir, 'run/control.sock') };
    await mkdir(path.dirname(layout.policyFile), { recursive: true });
    await writeFile(
      layout.policyFile,
      JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen: LISTEN }),
    );
    await mkdir(path.dirname(layout.serviceUnitFile), { recursive: true });
    await writeFile(layout.serviceUnitFile, '[Service]\n');
    await mkdir(path.dirname(layout.controlSocket), { recursive: true });
    const status = await switchInMemory({
      'storefront-primary-stage-web': '127.0.0.1:3295',
    }).client.status();
    const server = Bun.serve({
      unix: layout.controlSocket,
      fetch: () => Response.json({ ...status, listen: LISTEN }),
    });
    try {
      const report = await inspectTrafficSwitchNode({
        layout,
        devkitVersion: '0.317.0',
        expectedServices: (listen) =>
          readExpectedSwitchServices({
            stateRoot: dir,
            listen,
            includeRoot: null,
            effectiveNginx,
          }),
        effectiveNginx,
        socketState: async () => 'active',
        serviceState: async () => ({ activeState: 'active', restarts: 0, mainPid: 123 }),
      });
      expect(calls).toBe(1);
      expect(report.routes).toMatchObject({
        status: 'observed',
        items: [
          { service: 'storefront-primary-stage-web', route: 'web', slot: 'canonical' },
        ],
      });
    } finally {
      server.stop(true);
    }
  });
});
