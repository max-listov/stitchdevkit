import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { thisAccountName } from '../../src/this-account.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { NodeRouteLoggingOwnershipSchema } from '../src/contract/route-logging.ts';
import { DeploymentRouteRoleSchema } from '../src/contract/routing.ts';
import {
  initializeOwnedLogGenerations,
  rotateOwnedRouteLog,
} from '../src/node/logs/log-generation-owner.ts';
import { applyDeploymentRoute } from '../src/node/route/apply.ts';
import {
  deploymentRouteGroupId,
  NodeRouteDomainPolicySchema,
} from '../src/node/route/domain-policy.ts';
import type { NginxFragmentDriver } from '../src/node/route/driver.ts';
import { foreignConfigFingerprint } from '../src/node/route/fingerprint.ts';
import {
  deploymentRouteFragmentFile,
  renderDeploymentRouteFragment,
} from '../src/node/route/render.ts';
import {
  inspectRouteLogWriters,
  prepareRouteLogSources,
} from '../src/node/route/route-log-writer.ts';
import { inspectDeploymentRouteLogInventory } from '../src/node/route/route-logging.ts';
import { verifyInterruptedRouteRotation } from './fixtures/route-log-recovery.ts';
import {
  command,
  nginxFixtureWriterPids,
  reloadNginxFixture,
  selectLoopbackPorts,
} from './fixtures/route-logging-process.ts';

const tempRoot = temporaryRoots();

test('isolated real nginx routes ordinary/error/scanner/TLS/WebSocket evidence, reopens rotation and restores failed apply', async () => {
  const root = await tempRoot('route-log-conformance-');
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  const includeRoot = path.join(root, 'routes');
  const modulesRoot = path.join(root, 'modules-enabled');
  await mkdir(includeRoot);
  await mkdir(modulesRoot);
  const certificateFile = path.join(root, 'certificate.pem');
  const keyFile = path.join(root, 'key.pem');
  const issued = await command([
    'openssl',
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    keyFile,
    '-out',
    certificateFile,
    '-days',
    '1',
    '-subj',
    '/CN=example.invalid',
  ]);
  expect(issued.exitCode).toBe(0);
  const snippetFile = path.join(root, 'scanner.conf');
  const scanner = 'if ($request_uri ~ "^/blocked") { return 444; }';
  await writeFile(snippetFile, scanner);
  const securityFile = path.join(root, 'security.log');
  await writeFile(securityFile, '');
  await chmod(securityFile, 0o640);
  const owner = NodeRouteLoggingOwnershipSchema.parse({
    schema: 'node-route-logging-owner/v1',
    nodeId: 'node-example',
    logRoot: path.join(root, 'logs'),
    securitySnippetFile: snippetFile,
    securitySnippetSha256: createHash('sha256').update(scanner).digest('hex'),
    securityAccessFile: securityFile,
    accessFormat: 'combined',
    securityFormat: 'combined',
    retentionSeconds: 864000,
    maxGenerations: 16,
    maxBytes: 268435456,
    writerUid: uid,
    writerGid: gid,
  });
  const identity: ReleaseObservationIdentity = {
    schemaVersion: 1,
    projectId: 'example',
    deploymentId: 'main',
    environment: 'production',
  };
  const role = DeploymentRouteRoleSchema.parse({
    id: 'web',
    targetId: 'web',
    tls: { owner: 'external', certificateFile, keyFile },
    logging: {
      owner: 'node-owned',
      ordinary: { errorLevel: 'warn' },
      security: 'node-owned',
    },
  });
  let upgrades = 0;
  const upstream = Bun.serve({
    port: 0,
    fetch(request, server) {
      if (new URL(request.url).pathname === '/socket' && server.upgrade(request)) return;
      return new Response('project ordinary response');
    },
    websocket: {
      open(socket) {
        upgrades++;
        socket.send('websocket evidence');
      },
      message() {},
    },
  });
  if (!upstream.port) throw new Error('fixture upstream port missing');
  const upstreamPort = upstream.port;
  const domains = ['example.invalid', 'www.example.invalid'];
  const policy = NodeRouteDomainPolicySchema.parse({ identity, domains });
  const routeId = deploymentRouteGroupId(domains);
  const file = deploymentRouteFragmentFile(includeRoot, identity, routeId);
  const nginxConfig = path.join(root, 'nginx.conf');
  const neighborAccess = path.join(root, 'neighbor-access.log');
  const neighborSecurity = path.join(root, 'neighbor-security.log');
  /*
   * Ports are chosen free and nginx binds them a moment later. On a host whose ephemeral range is
   * the whole port space, another test's listener can take one in between; that start is retried on
   * fresh ports, and only that one — any other refused start fails at once with its cause.
   */
  const configure = async () => {
    const { httpPort, tlsPort, neighborPort } = await selectLoopbackPorts((reserve) => ({
      httpPort: reserve(),
      tlsPort: reserve(),
      neighborPort: reserve(),
    }));
    const binding = {
      domains: ['example.invalid', 'www.example.invalid'],
      listeners: [
        { port: httpPort, tls: false },
        { port: tlsPort, tls: true },
      ],
      upstreamHost: '127.0.0.1',
      upstreamPort,
    };
    const rendered = renderDeploymentRouteFragment({
      domainPolicy: policy,
      identity,
      role,
      binding,
      exposure: 'localhost',
      bindAddress: '127.0.0.1',
      loggingOwnership: owner,
    });
    await writeFile(file, rendered.contents);
    await writeFile(
      nginxConfig,
      `${uid === 0 ? `user ${thisAccountName()};` : ''} pid ${root}/nginx.pid; error_log ${root}/nginx-error.log; include ${modulesRoot}/*.conf; events { worker_connections 128; }
http { map $http_upgrade $http_connection { default upgrade; '' close; }
map $status $neighbor_ordinary { default 1; 444 0; } map $status $neighbor_scanner { default 0; 444 1; }
include ${includeRoot}/*.conf;
server { listen 127.0.0.1:${neighborPort}; server_name neighbor.invalid; include ${snippetFile}; access_log ${neighborAccess} combined if=$neighbor_ordinary; access_log ${neighborSecurity} combined if=$neighbor_scanner; location / { return 200 'neighbor'; } }
}`,
    );
    return { httpPort, tlsPort, neighborPort, binding, rendered };
  };
  let { httpPort, tlsPort, neighborPort, binding, rendered } = await configure();
  const executable = Bun.which('nginx', {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  });
  if (!executable) throw new Error('native nginx fixture executable unavailable');
  const nginx = async (args: string[]) =>
    command(
      [executable, '-p', `${root}/`, '-c', nginxConfig, ...args],
      args.length === 0
        ? 'the isolated nginx daemon is stopped by the fixture finally block'
        : undefined,
    );
  const reload = () => reloadNginxFixture(path.join(root, 'nginx.pid'), nginx);
  const inspectWriters: typeof inspectRouteLogWriters = async (input) =>
    inspectRouteLogWriters({
      ...input,
      writerPids: await nginxFixtureWriterPids(path.join(root, 'nginx.pid')),
    });
  let started = false;
  try {
    const provisional = inspectDeploymentRouteLogInventory({
      identity,
      routeId,
      domains: binding.domains,
      policy: role.logging ?? {
        owner: 'node-owned',
        ordinary: { errorLevel: 'warn' },
        security: 'node-owned',
      },
      ownership: owner,
      effectiveConfig: '',
      capturedAt: new Date().toISOString(),
    });
    await prepareRouteLogSources(provisional.sources, { logRoot: owner.logRoot });
    expect((await nginx(['-t'])).exitCode).toBe(0);
    // tolerates: an error log nginx never created; stderr alone is the cause then.
    const errorLog = () =>
      readFile(path.join(root, 'nginx-error.log'), 'utf8').catch(() => '');
    let start = await nginx([]);
    for (
      let attempt = 1;
      start.exitCode !== 0 &&
      attempt < 3 &&
      /Address already in use/.test(`${start.stderr}${await errorLog()}`);
      attempt += 1
    ) {
      ({ httpPort, tlsPort, neighborPort, binding, rendered } = await configure());
      start = await nginx([]);
    }
    /* A refused start names its cause: nginx's own stderr and error log. */
    expect(start.exitCode, `${start.stderr}\n${await errorLog()}`).toBe(0);
    started = true;
    // Live probes use fresh connections while reload retires the previous worker generation.
    const ordinary = (route: string, host = 'example.invalid', port = httpPort) =>
      fetch(`http://127.0.0.1:${port}${route}`, {
        headers: { Host: host, Connection: 'close' },
        signal: AbortSignal.timeout(2000),
        keepalive: false,
      });
    await until(async () => (await ordinary('/ready').catch(() => null))?.status === 200);
    expect(await (await ordinary('/api/ordinary')).text()).toBe(
      'project ordinary response',
    );
    expect((await ordinary('/www/ordinary', 'www.example.invalid')).status).toBe(200);
    expect(
      (
        await fetch(`https://127.0.0.1:${tlsPort}/tls/ordinary`, {
          headers: { Host: 'example.invalid' },
          tls: { rejectUnauthorized: false },
          keepalive: false,
        })
      ).status,
    ).toBe(200);
    const socket = new WebSocket(`ws://127.0.0.1:${httpPort}/socket`);
    await new Promise<void>((resolve, reject) => {
      // sleeps: the bound that fails the test when the WebSocket never opens.
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error('WebSocket deadline'));
      }, 2000);
      socket.onmessage = (event) => {
        expect(event.data).toBe('websocket evidence');
        clearTimeout(timer);
        socket.close();
        resolve();
      };
      socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error('WebSocket failed'));
      };
    });
    expect(upgrades).toBe(1);
    const scannerClosed = await ordinary('/blocked/probe').then(
      () => false,
      () => true,
    );
    expect(scannerClosed).toBe(true);
    const neighbor = await ordinary(
      '/neighbor/ordinary',
      'neighbor.invalid',
      neighborPort,
    );
    expect(neighbor.status).toBe(200);
    expect(await neighbor.text()).toBe('neighbor');
    expect(
      await ordinary('/blocked/neighbor', 'neighbor.invalid', neighborPort).then(
        () => false,
        () => true,
      ),
    ).toBe(true);
    const extraContexts = rendered.contents.replace(
      /\n}\n$/,
      `
    location /redirect { return 302 /destination; }
    location /internal { error_page 418 = @rewritten; return 418; }
    location @rewritten { return 200 'internal response'; }
}\n`,
    );
    expect(extraContexts).not.toBe(rendered.contents);
    await writeFile(file, extraContexts);
    expect((await nginx(['-t'])).exitCode).toBe(0);
    await reload();
    await until(
      async () =>
        (
          await fetch(`http://127.0.0.1:${httpPort}/redirect`, {
            headers: { Host: 'example.invalid', Connection: 'close' },
            redirect: 'manual',
            keepalive: false,
          })
        ).status === 302,
    );
    expect(await (await ordinary('/internal')).text()).toBe('internal response');
    const nestedConfig = await nginx(['-T']);
    const nestedInventory = inspectDeploymentRouteLogInventory({
      identity,
      routeId,
      domains: binding.domains,
      policy: role.logging ?? {
        owner: 'node-owned',
        ordinary: { errorLevel: 'warn' },
        security: 'node-owned',
      },
      ownership: owner,
      effectiveConfig: nestedConfig.stdout,
      capturedAt: new Date().toISOString(),
    });
    expect(nestedInventory.status).toBe('verified');
    expect(
      nestedInventory.contexts.some((context) => context.endsWith('location:@rewritten')),
    ).toBe(true);
    await writeFile(
      file,
      extraContexts.replace(
        'location /redirect {',
        'location /redirect { access_log off;',
      ),
    );
    expect((await nginx(['-t'])).exitCode).toBe(0);
    const overrideConfig = await nginx(['-T']);
    expect(
      inspectDeploymentRouteLogInventory({
        identity,
        routeId,
        domains: binding.domains,
        policy: role.logging ?? {
          owner: 'node-owned',
          ordinary: { errorLevel: 'warn' },
          security: 'node-owned',
        },
        ownership: owner,
        effectiveConfig: overrideConfig.stdout,
        capturedAt: new Date().toISOString(),
      }).status,
    ).toBe('unresolved');
    await writeFile(file, rendered.contents);
    await reload();
    const dumped = await nginx(['-T']);
    expect(dumped.exitCode).toBe(0);
    const capturedAt = new Date().toISOString();
    const inventory = inspectDeploymentRouteLogInventory({
      identity,
      routeId,
      domains: binding.domains,
      policy: role.logging ?? {
        owner: 'node-owned',
        ordinary: { errorLevel: 'warn' },
        security: 'node-owned',
      },
      ownership: owner,
      effectiveConfig: dumped.stdout,
      capturedAt,
      activatedAt: capturedAt,
    });
    expect(inventory.reasons).toEqual([]);
    const access = inventory.sources.find((source) => source.kind === 'access');
    const error = inventory.sources.find((source) => source.kind === 'error');
    if (!access || !error) throw new Error('source inventory incomplete');
    await until(async () =>
      (await readFile(access.file, 'utf8')).includes('/tls/ordinary'),
    );
    const accessText = await readFile(access.file, 'utf8');
    expect(accessText.match(/GET \/api\/ordinary /g)).toHaveLength(1);
    expect(accessText).not.toContain('/blocked/');
    expect(accessText).not.toContain('/neighbor/');
    expect(await readFile(securityFile, 'utf8')).toContain('/blocked/probe');
    expect(await readFile(securityFile, 'utf8')).not.toContain('/api/ordinary');
    expect(await readFile(neighborAccess, 'utf8')).toContain('/neighbor/ordinary');
    expect(await readFile(neighborAccess, 'utf8')).not.toContain('/api/ordinary');
    expect(await readFile(neighborSecurity, 'utf8')).toContain('/blocked/neighbor');
    const writers = await inspectWriters({
      sources: inventory.sources,
      inventorySha256: inventory.inventorySha256,
      capturedAt,
    });
    expect(writers.reasons).toEqual([]);
    const firstInode = writers.sources.find(
      (source) => source.sourceId === access.sourceId,
    )?.inode;
    const generationBinding = {
      stateRoot: path.join(root, 'state'),
      source: access,
      configDigest: inventory.writerConfigSha256,
    };
    await initializeOwnedLogGenerations(generationBinding);
    const rotated = await rotateOwnedRouteLog({
      ...generationBinding,
      logRoot: owner.logRoot,
      inspect: inspectWriters,
      reopen: async () => {
        expect((await nginx(['-s', 'reopen'])).exitCode).toBe(0);
      },
    });
    expect(rotated.generations).toHaveLength(2);
    expect(rotated.generations[0]?.sealed).toBe(true);
    expect((await ordinary('/after-reopen')).status).toBe(200);
    await until(async () =>
      (await readFile(access.file, 'utf8')).includes('/after-reopen'),
    );
    const reopened = await inspectWriters({
      sources: inventory.sources,
      inventorySha256: inventory.inventorySha256,
      capturedAt,
      generations: { [access.sourceId]: 1 },
    });
    expect(
      reopened.sources.find((source) => source.sourceId === access.sourceId)?.inode,
    ).not.toBe(firstInode);
    expect(
      reopened.sources.find((source) => source.sourceId === access.sourceId)?.generation,
    ).toBe(1);
    await verifyInterruptedRouteRotation(
      { ...generationBinding, logRoot: owner.logRoot },
      () => nginx(['-s', 'reopen']),
      inspectWriters,
    );
    upstream.stop(true);
    expect((await ordinary('/error-probe')).status).toBe(502);
    await until(async () =>
      (await readFile(error.file, 'utf8')).includes('/error-probe'),
    );
    expect(await readFile(path.join(root, 'nginx-error.log'), 'utf8')).not.toContain(
      '/error-probe',
    );
    const before = await readFile(file, 'utf8');
    const foreign = foreignConfigFingerprint(dumped.stdout, includeRoot, [root]);
    const driver: NginxFragmentDriver = {
      readFragment: async (candidate) => readFile(candidate, 'utf8'),
      writeFragment: async (candidate, contents) => writeFile(candidate, contents),
      removeFragment: async (candidate) => rm(candidate, { force: true }),
      effectiveConfig: async () => {
        const result = await nginx(['-T']);
        return result.exitCode === 0
          ? { status: 'ok', text: result.stdout }
          : { status: 'unavailable' };
      },
      test: async () => ({ ok: true }),
      reload: async () => {
        throw new Error('fixture reload refusal');
      },
      prepareLogSources: prepareRouteLogSources,
      inspectLogWriters: inspectWriters,
    };
    const failed = await applyDeploymentRoute({
      identity,
      companions: [],
      plan: { kind: 'route', role, binding, exposure: 'localhost' },
      ownership: {
        includeRoot,
        exposureAddresses: { localhost: '127.0.0.1' },
        credentialRoots: [root],
        logging: owner,
        domainPolicies: [policy],
      },
      driver,
      expectedForeign: foreign,
      stateRoot: path.join(root, 'state'),
      lock: async (action) => action(),
      certificates: {
        read: async () => ({ status: 'ok', notAfter: '2027-01-01T00:00:00.000Z' }),
      },
    });
    expect(failed.status).toBe('refused');
    if (failed.status === 'refused') expect(failed.reason).toBe('reload-failed');
    expect(await readFile(file, 'utf8')).toBe(before);
    expect((await nginx(['-t'])).exitCode).toBe(0);
    driver.reload = async () => {
      await reload();
    };
    const installed = await applyDeploymentRoute({
      identity,
      companions: [],
      plan: { kind: 'route', role, binding, exposure: 'localhost' },
      ownership: {
        includeRoot,
        exposureAddresses: { localhost: '127.0.0.1' },
        credentialRoots: [root],
        logging: owner,
        domainPolicies: [policy],
      },
      driver,
      expectedForeign: foreign,
      stateRoot: path.join(root, 'state'),
      lock: async (action) => action(),
      certificates: {
        read: async () => ({ status: 'ok', notAfter: '2027-01-01T00:00:00.000Z' }),
      },
    });
    expect(installed.status).toBe('installed');
    if (installed.status === 'installed')
      expect(installed.fragment.logging?.status).toBe('verified');
    await chmod(access.file, 0o666);
    expect(
      (
        await inspectWriters({
          sources: inventory.sources,
          inventorySha256: inventory.inventorySha256,
          capturedAt,
        })
      ).reasons,
    ).toContain(`writer-permission-mismatch:${access.sourceId}`);
  } finally {
    upstream.stop(true);
    if (started) await nginx(['-s', 'quit']);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
