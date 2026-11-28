import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  DeploymentRouteLogSourceSchema,
  NodeRouteLoggingOwnershipSchema,
} from '../src/contract/route-logging.ts';
import { DeploymentRouteRoleSchema } from '../src/contract/routing.ts';
import { effectiveNginxServers } from '../src/node/nginx/nginx-effective-logging.ts';
import { parseEffectiveNginxConfig } from '../src/node/nginx/nginx-grammar.ts';
import { renderDeploymentRouteFragment } from '../src/node/route/render.ts';
import {
  inspectDeploymentRouteLogInventory,
  routeLogSources,
} from '../src/node/route/route-logging.ts';

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example',
  deploymentId: 'main',
  environment: 'production',
};
const scanner = 'if ($request_uri ~ "^/blocked") { return 444; }';
const owner = NodeRouteLoggingOwnershipSchema.parse({
  schema: 'node-route-logging-owner/v1',
  nodeId: 'node-example',
  logRoot: '/var/log/example-routes',
  securitySnippetFile: '/etc/nginx/scanner.conf',
  securitySnippetSha256: createHash('sha256').update(scanner).digest('hex'),
  securityAccessFile: '/var/log/example-security.log',
  accessFormat: 'combined',
  securityFormat: 'combined',
  retentionSeconds: 864000,
  maxGenerations: 16,
  maxBytes: 268435456,
  writerUid: 0,
  writerGid: 0,
});
const role = DeploymentRouteRoleSchema.parse({
  id: 'web',
  targetId: 'web',
  logging: {
    owner: 'node-owned',
    ordinary: { errorLevel: 'warn' },
    security: 'node-owned',
  },
});
const rendered = renderDeploymentRouteFragment({
  identity,
  role,
  binding: {
    domains: ['example.invalid'],
    listeners: [{ port: 8080, tls: false }],
    upstreamHost: '127.0.0.1',
    upstreamPort: 9080,
  },
  exposure: 'public',
  bindAddress: '127.0.0.1',
  loggingOwnership: owner,
});
function config(fragment = rendered.contents, snippet = scanner) {
  return `# configuration file /etc/nginx/nginx.conf:\nhttp { include /etc/nginx/routes.conf; }\n# configuration file /etc/nginx/routes.conf:\n${fragment}\n# configuration file /etc/nginx/scanner.conf:\n${snippet}\n`;
}
function inspect(text: string) {
  return inspectDeploymentRouteLogInventory({
    identity,
    routeId: role.id,
    domains: ['example.invalid'],
    policy: role.logging ?? {
      owner: 'node-owned',
      ordinary: { errorLevel: 'warn' },
      security: 'node-owned',
    },
    ownership: owner,
    effectiveConfig: text,
    capturedAt: '2026-01-01T00:00:00.000Z',
  });
}

describe('effective route logging ownership', () => {
  test('opt-in strict schemas reject consumer paths, scope and shared reset', () => {
    expect(
      DeploymentRouteRoleSchema.safeParse({
        ...role,
        logging: { ...role.logging, accessLog: '/tmp/arbitrary' },
      }).success,
    ).toBe(false);
    expect(
      NodeRouteLoggingOwnershipSchema.safeParse({ ...owner, logRoot: '/var/log/../tmp' })
        .success,
    ).toBe(false);
    expect(
      NodeRouteLoggingOwnershipSchema.safeParse({ ...owner, owner: 'consumer' }).success,
    ).toBe(false);
    const sources = routeLogSources({
      identity,
      routeId: role.id,
      policy: role.logging ?? {
        owner: 'node-owned',
        ordinary: { errorLevel: 'warn' },
        security: 'node-owned',
      },
      ownership: owner,
    });
    const security = sources.find((source) => source.kind === 'security');
    expect(security?.resetCapability).toBe('forbidden');
    expect(
      DeploymentRouteLogSourceSchema.safeParse({
        ...security,
        resetCapability: 'preserve-inode',
      }).success,
    ).toBe(false);
  });
  test('one include grammar resolves inherited http, server, location and conditional destinations', () => {
    const text =
      '# configuration file /etc/nginx/nginx.conf:\nhttp { access_log /var/log/shared.log; error_log /var/log/error.log warn; include /etc/nginx/sites/*.conf; }\n# configuration file /etc/nginx/sites/site.conf:\nserver { listen 8080; server_name example.invalid; include /etc/nginx/location.conf; }\n# configuration file /etc/nginx/location.conf:\nlocation / { proxy_pass http://127.0.0.1:9080; } location @internal { access_log off; error_log /var/log/internal.log crit; }';
    const servers = effectiveNginxServers(text);
    expect(servers).toHaveLength(1);
    expect(
      servers[0]?.logging.find((context) => context.context.endsWith('location:/'))
        ?.access[0]?.file,
    ).toBe('/var/log/shared.log');
    const internal = servers[0]?.logging.find((context) =>
      context.context.endsWith('location:@internal'),
    );
    expect(internal?.access).toEqual([]);
    expect(internal?.error).toEqual([{ file: '/var/log/internal.log', level: 'crit' }]);
    expect(servers[0]?.unresolved).toEqual([]);
  });
  test('quotes/comments/braces do not create phantom servers and malformed configs refuse', () => {
    expect(
      effectiveNginxServers(
        'http { # server { fake\n server { listen 8080; server_name example.invalid; return 200 "a { b }"; } }',
      ),
    ).toHaveLength(1);
    expect(() => parseEffectiveNginxConfig('server { listen 8080;')).toThrow('unclosed');
    expect(
      parseEffectiveNginxConfig('server { include $dynamic; }').unresolved,
    ).toContain('unsupported include in <fragment>');
    expect(() =>
      parseEffectiveNginxConfig(
        '# configuration file /etc/nginx/nginx.conf:\ninclude /etc/nginx/nginx.conf;',
      ),
    ).toThrow('recursive');
  });
  test('writer generation identity survives upstream changes and rollback while detecting logging drift', () => {
    const initial = inspect(config());
    const changed = inspect(
      config(rendered.contents.replaceAll('127.0.0.1:9080', '127.0.0.1:9081')),
    );
    expect(changed.status).toBe('verified');
    expect(changed.configSha256).not.toBe(initial.configSha256);
    expect(changed.writerConfigSha256).toBe(initial.writerConfigSha256);
    expect(inspect(config()).writerConfigSha256).toBe(initial.writerConfigSha256);
    const drift = inspect(config(rendered.contents.replace(' warn;', ' error;')));
    expect(drift.status).toBe('unresolved');
    expect(drift.writerConfigSha256).not.toBe(initial.writerConfigSha256);
  });
  test('empty module masks preserve verified inventory without hiding missing required sources', () => {
    const text = config().replace(
      'http {',
      'include /etc/nginx/modules-enabled/*.conf;\nhttp {',
    );
    const inventory = inspect(text);
    expect(inventory.status).toBe('verified');
    expect(inventory.reasons).toEqual([]);
    expect(inventory.sources).toEqual(inspect(config()).sources);
    const missing = inspect(
      text.replace('http {', 'include /etc/nginx/modules-enabled/missing.conf;\nhttp {'),
    );
    expect(missing.status).toBe('unresolved');
    expect(missing.reasons).toEqual([
      'unresolved include /etc/nginx/modules-enabled/missing.conf',
    ]);
    const incomplete = inspect(
      text.slice(0, text.indexOf('# configuration file /etc/nginx/scanner.conf:')),
    );
    expect(incomplete.status).toBe('unresolved');
    expect(incomplete.reasons).toContain('unresolved include /etc/nginx/scanner.conf');
    expect(incomplete.reasons).toContain('security-snippet-owner-digest-unverified');
  });
  test('verified sources require every final context and complementary security maps', () => {
    const inventory = inspect(config());
    expect(inventory.status).toBe('verified');
    expect(inventory.sources).toHaveLength(3);
    expect(inventory.historicalBoundary).toEqual({
      kind: 'ownership-activation',
      from: null,
      earlier: 'gap',
    });
    expect(
      inspect(
        config(
          rendered.contents.replace(
            'proxy_http_version 1.1;',
            'proxy_http_version 1.1; access_log off;',
          ),
        ),
      ).reasons.some((reason) => reason.startsWith('ordinary/security-writer-count')),
    ).toBe(true);
    expect(
      inspect(config(rendered.contents.replace('444 0;', '444 1;'))).reasons,
    ).toContain('unverified-complementary-status-maps');
    expect(
      inspect(config(rendered.contents, 'if ($request_uri ~ "^/other") { return 444; }'))
        .reasons,
    ).toContain('security-snippet-owner-digest-unverified');
    expect(
      inspect(
        config(
          rendered.contents.replace(
            'proxy_http_version 1.1;',
            'proxy_http_version 1.1; access_log /var/log/shared.log combined;',
          ),
        ),
      ).status,
    ).toBe('unresolved');
  });
});
