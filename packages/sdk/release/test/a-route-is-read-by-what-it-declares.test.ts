import { expect, test } from 'bun:test';
import { HostRouteDeclarationSchema } from '../src/contract/routing.ts';
import { effectiveNginxServers } from '../src/node/nginx/nginx-effective-logging.ts';
import { observeDeclaredRoute } from '../src/node/route/route-observation.ts';

const deployment = {
  schemaVersion: 1,
  projectId: 'sample',
  deploymentId: 'primary',
  environment: 'production',
};
const tls = {
  owner: 'external',
  certificateFile: '/etc/tls/site.pem',
  keyFile: '/etc/tls/site.key',
};
const listeners = [
  { port: 80, tls: false },
  { port: 443, tls: true },
];

function observe(declaration: unknown, text: string) {
  const parsed = HostRouteDeclarationSchema.parse(declaration);
  const observed = observeDeclaredRoute({
    declaration: parsed,
    declarations: [parsed],
    servers: effectiveNginxServers(text),
    text,
  });
  return {
    reasons: observed.reasons,
    unknown: observed.unknown,
    from: observed.effectiveUpstreams,
  };
}

/* The HTTP half a renewer leaves: a challenge directory resolved by try_files, and the redirect. */
const challengeAndRedirect = `server {
    listen 80;
    server_name app.invalid;
    location /.well-known/acme-challenge/ { root /var/www/challenge; try_files $uri =404; }
    location / { return 301 https://$host$request_uri; }
}`;

test('a proxied route is read by its upstream alone: a directory of files in its servers is not what it leads to', () => {
  const proxied = {
    schema: 'host-route-declaration/v1',
    deployment,
    id: 'web',
    targetId: 'web',
    domains: ['app.invalid'],
    listeners,
    tls,
    upstream: 'http://127.0.0.1:3100',
  };
  const text = `${challengeAndRedirect}
server {
    listen 443 ssl;
    server_name app.invalid;
    ssl_certificate /etc/tls/site.pem;
    ssl_certificate_key /etc/tls/site.key;
    location / { proxy_pass http://127.0.0.1:3100; }
}`;
  expect(observe(proxied, text)).toEqual({
    reasons: [],
    unknown: false,
    from: ['http://127.0.0.1:3100'],
  });
});

test("a route of files is read by the root that answers its origin, the location's own or the server's", () => {
  const files = {
    schema: 'host-route-declaration/v1',
    deployment,
    id: 'web',
    targetId: 'site',
    domains: ['site.invalid'],
    listeners: [{ port: 80, tls: false }],
    serving: { root: 'dist' },
    servedDirectory: 'file:///srv/site/current/dist',
  };
  const server = (body: string) =>
    `server {\n    listen 80;\n    server_name site.invalid;\n${body}\n}`;
  /* As a person writes it: the root on the server, the location resolving the file. */
  expect(
    observe(
      files,
      server(
        '    root /srv/site/current/dist;\n    location / { try_files $uri $uri.html =404; }',
      ),
    ),
  ).toEqual({ reasons: [], unknown: false, from: ['file:///srv/site/current/dist'] });
  /* As the node writes it: the root in the location. */
  expect(
    observe(
      files,
      server('    location / { root /srv/site/current/dist; try_files $uri =404; }'),
    ),
  ).toMatchObject({ reasons: [] });
  /* The origin answers from another directory, whatever a side location serves. */
  expect(
    observe(
      files,
      server(
        '    location / { root /srv/old; try_files $uri =404; }\n    location /extra/ { root /srv/site/current/dist; try_files $uri =404; }',
      ),
    ),
  ).toMatchObject({ reasons: ['upstream-mismatch'], from: ['file:///srv/old'] });
  /* A server that proxies where files were declared. */
  expect(
    observe(files, server('    location / { proxy_pass http://127.0.0.1:3100; }')),
  ).toMatchObject({ reasons: ['upstream-mismatch'] });
});
