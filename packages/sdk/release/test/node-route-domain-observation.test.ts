import { expect, test } from 'bun:test';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import { DeploymentRouteRoleSchema } from '../src/contract/routing.ts';
import { nodeOwnedRouteLogs } from '../src/epochs/log-files.ts';
import { HostAppRowSchema } from '../src/host-apps/contract.ts';
import {
  deploymentRouteGroupId,
  NodeRouteDomainPolicySchema,
} from '../src/node/route/domain-policy.ts';
import { renderDeploymentRouteFragment } from '../src/node/route/render.ts';
import { createHostRoutingInventoryReader } from '../src/node/route/routing.ts';
import { createEpochHost } from './epochs-host-fixture.ts';

test('domain observation is independent of generator policy and refuses duplicate listeners', async () => {
  const identity = ReleaseObservationIdentitySchema.parse({
    schemaVersion: 1,
    projectId: 'sample',
    deploymentId: 'primary',
    environment: 'production',
  });
  const domains = ['shop.invalid', 'www.shop.invalid'];
  const policy = NodeRouteDomainPolicySchema.parse({
    identity,
    domains: [...domains].reverse(),
    redirectHttpToHttps: true,
  });
  const binding = {
    domains,
    listeners: [
      { port: 80, tls: false },
      { port: 443, tls: true },
    ],
    upstreamHost: '127.0.0.1',
    upstreamPort: 3100,
  };
  const role = DeploymentRouteRoleSchema.parse({
    id: 'web',
    targetId: 'web',
    pathPrefix: '/',
    exposure: null,
    tls: {
      owner: 'external',
      certificateFile: '/etc/tls/cert.pem',
      keyFile: '/etc/tls/key.pem',
    },
  });
  const rendered = renderDeploymentRouteFragment({
    identity,
    role,
    binding,
    domainPolicy: policy,
    exposure: 'public',
    bindAddress: '0.0.0.0',
  });
  const row = HostAppRowSchema.parse({
    identity: { ...identity, targetId: 'web' },
    management: 'release',
    selector: 'sample/primary/production/web',
    alias: 'sample',
    process: 'web',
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
  const read = async (text: string, domainPolicies = [policy]) =>
    createHostRoutingInventoryReader({
      nodeId: 'node-sample',
      catalogRevision: 1,
      declarations: [
        {
          schema: 'host-route-declaration/v1',
          deployment: identity,
          id: 'web',
          targetId: 'web',
          domains,
          listeners: binding.listeners,
          upstream: rendered.upstream,
          tls: role.tls,
        },
      ],
      appRows: [row],
      domainPolicies,
      driver: { effectiveConfig: async () => ({ status: 'ok', text }) },
    }).read();
  expect((await read(rendered.contents)).rows[0]?.status).toBe('serving');
  const alias = `upstream sample_backend { server 127.0.0.1:3100 max_fails=0; }\n${rendered.contents.replace('proxy_pass http://127.0.0.1:3100;', 'proxy_pass http://sample_backend;')}`;
  expect((await read(alias)).rows[0]?.status).toBe('serving');
  expect(
    (await read(alias.replace(':3100 max_fails=0;', ':3100 down;'))).rows[0]?.reasons,
  ).toContain('upstream-mismatch');
  const foreignProxy = rendered.contents.replace(
    '    location / {\n        proxy_pass',
    '    location /other { proxy_pass http://127.0.0.1:9999; }\n    location / {\n        proxy_pass',
  );
  expect((await read(foreignProxy)).rows[0]?.reasons).toContain('upstream-mismatch');
  expect((await read(rendered.contents, [])).rows[0]?.status).toBe('serving');
  const duplicate = `${rendered.contents}\nserver { listen 80; server_name shop.invalid www.shop.invalid; return 301 https://$host$request_uri; }`;
  expect((await read(duplicate)).rows[0]?.status).toBe('drift');
});

test('two roles on one domain use exactly one pair of epoch log sources', async () => {
  const fixture = await createEpochHost();
  const first = fixture.subject.routes[0];
  if (!first) throw new Error('fixture route missing');
  const policy = NodeRouteDomainPolicySchema.parse({
    identity: fixture.subject.identity,
    domains: first.domains,
  });
  const subject = { ...fixture.subject, routes: [first, { ...first, id: 'api' }] };
  const input = {
    subject,
    ownership: { ...fixture.ownership, domainPolicies: [policy] },
    nodeStateRoot: fixture.nodeStateRoot,
  };
  const logs = nodeOwnedRouteLogs(input);
  expect(logs).toHaveLength(2);
  expect(new Set(logs.map((one) => one.source.sourceId)).size).toBe(2);
  expect(
    logs.every((one) => one.routeId === deploymentRouteGroupId(first.domains)),
  ).toBeTrue();
  const second = subject.routes[1];
  if (!second?.logging) throw new Error('fixture logging missing');
  const logging = second.logging;
  expect(() =>
    nodeOwnedRouteLogs({
      ...input,
      subject: {
        ...subject,
        routes: [
          first,
          {
            ...second,
            logging: { ...logging, ordinary: { errorLevel: 'error' } },
          },
        ],
      },
    }),
  ).toThrow('epoch-route-source-identity-conflict');
});
