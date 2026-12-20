import { expect, test } from 'bun:test';
import { HostRouteDeclarationSchema } from '../src/contract/routing.ts';
import { HostAppRowSchema } from '../src/host-apps/contract.ts';
import { createHostRoutingInventoryReader } from '../src/node/route/routing.ts';

const identity = {
  schemaVersion: 1,
  projectId: 'sample',
  deploymentId: 'primary',
  environment: 'production',
};
const web = HostRouteDeclarationSchema.parse({
  schema: 'host-route-declaration/v1',
  deployment: identity,
  id: 'web',
  targetId: 'web',
  domains: ['shop.invalid', 'www.shop.invalid'],
  listeners: [
    { port: 80, tls: false },
    { port: 443, tls: true },
  ],
  upstream: 'http://127.0.0.1:3100',
  tls: {
    owner: 'external',
    certificateFile: '/etc/tls/cert.pem',
    keyFile: '/etc/tls/key.pem',
  },
});
const api = HostRouteDeclarationSchema.parse({
  ...web,
  id: 'api',
  targetId: 'api',
  pathPrefix: '/api/',
  upstream: 'http://127.0.0.1:3101',
});
const config = `
server {
  listen 80;
  server_name www.shop.invalid shop.invalid;
  return 308 https://$host$request_uri;
}
server {
  listen 443 ssl;
  listen [::]:443 ssl;
  server_name shop.invalid www.shop.invalid;
  ssl_certificate /etc/tls/cert.pem;
  ssl_certificate_key /etc/tls/key.pem;
  location /.well-known/acme-challenge/ { root /var/www/acme; }
  location / { proxy_pass http://127.0.0.1:3100; }
  location ^~ /api/ { proxy_pass http://127.0.0.1:3101/; }
}`;

function app(route: typeof web) {
  return HostAppRowSchema.parse({
    identity: { ...route.deployment, targetId: route.targetId },
    management: 'release',
    selector: `${route.deployment.projectId}/${route.deployment.deploymentId}/production/${route.targetId}`,
    alias: 'sample',
    process: route.targetId,
    state: 'running',
    incident: null,
    releaseSha: 'a'.repeat(40),
    unit: null,
    pid: 42,
    uptimeMs: 1000,
    restarts: 0,
    cpuUsageNSec: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    contract: 'operator-v1',
  });
}

async function read(text = config, declarations = [web, api]) {
  return createHostRoutingInventoryReader({
    nodeId: 'node-sample',
    catalogRevision: 1,
    declarations,
    appRows: declarations.map(app),
    driver: { effectiveConfig: async () => ({ status: 'ok', text }) },
  }).read();
}

test('project-owned HTTPS redirect and several paths serve without a generator policy', async () => {
  const answer = await read();
  expect(answer.outcome).toBe('ok');
  expect(answer.rows.map((row) => row.status)).toEqual(['serving', 'serving']);
});

test('a wrong certificate or key reference is drift even when upstreams agree', async () => {
  for (const reference of ['cert.pem', 'key.pem']) {
    const answer = await read(config.replace(reference, 'wrong.pem'));
    expect(answer.rows.every((row) => row.reasons.includes('tls-mismatch'))).toBe(true);
    expect(answer.rows.every((row) => row.status === 'drift')).toBe(true);
  }
});

test('a second deployment cannot also claim a declared domain and path', async () => {
  const foreign = HostRouteDeclarationSchema.parse({
    ...web,
    deployment: { ...identity, projectId: 'other' },
  });
  const answer = await read(config, [web, api, foreign]);
  expect(answer.rows[0]?.reasons).toContain('owner-conflict');
  expect(answer.rows[2]?.reasons).toContain('owner-conflict');
  expect(answer.rows[0]?.status).toBe('drift');
  expect(answer.rows[2]?.status).toBe('drift');
});

test('wrong declared path and wrong upstream are distinct refusals', async () => {
  const path = await read(config.replace('location ^~ /api/', 'location /other/'));
  expect(path.rows[1]?.reasons).toContain('path-mismatch');
  const target = await read(config.replace(':3101/', ':9999/'));
  expect(target.rows[1]?.reasons).toContain('upstream-mismatch');
});

test('duplicate listeners and foreign redirects cannot claim serving', async () => {
  const duplicate = await read(
    `${config}\nserver { listen 443 ssl; server_name shop.invalid www.shop.invalid; location / { proxy_pass http://127.0.0.1:3100; } }`,
  );
  expect(duplicate.rows[0]?.reasons).toContain('listener-mismatch');
  const foreign = await read(
    config.replace('https://$host$request_uri', 'https://foreign.invalid$request_uri'),
  );
  expect(foreign.rows[0]?.status).toBe('drift');
});

test('unresolved configuration is unknown and never a healthy zero', async () => {
  const answer = await read(`${config}\ninclude /etc/nginx/missing.conf;`);
  expect(answer.rows.every((row) => row.status === 'unknown')).toBe(true);
  expect(answer.outcome).toBe('degraded');
  const unavailable = await createHostRoutingInventoryReader({
    nodeId: 'node-sample',
    catalogRevision: 1,
    declarations: [web],
    appRows: [app(web)],
    driver: { effectiveConfig: async () => ({ status: 'unavailable' }) },
  }).read();
  expect(unavailable.outcome).toBe('unavailable');
  expect(unavailable.rows[0]?.status).toBe('unknown');
});

test('dynamic routing and conditional redirects remain unknown, not proven drift', async () => {
  const dynamic = await read(
    config.replace('http://127.0.0.1:3101/', 'http://$backend/'),
  );
  expect(dynamic.rows[1]?.status).toBe('unknown');
  expect(dynamic.rows[1]?.reasons).not.toContain('upstream-mismatch');
  const conditional = await read(
    config.replace(
      'return 308 https://$host$request_uri;',
      'if ($host) { return 308 https://$host$request_uri; }',
    ),
  );
  expect(conditional.rows[0]?.status).toBe('unknown');
});

test('certificate references inherited from http are checked as actual server bindings', async () => {
  const inherited = `http { ssl_certificate /etc/tls/cert.pem; ssl_certificate_key /etc/tls/key.pem; ${config.replace('  ssl_certificate /etc/tls/cert.pem;\n  ssl_certificate_key /etc/tls/key.pem;', '')} }`;
  expect((await read(inherited)).outcome).toBe('ok');
});
