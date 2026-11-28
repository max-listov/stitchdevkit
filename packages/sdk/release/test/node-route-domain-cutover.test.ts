import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import { DeploymentRouteRoleSchema } from '../src/contract/routing.ts';
import { nginxFileDirectives } from '../src/node/nginx/nginx-grammar.ts';
import { applyDeploymentRoute } from '../src/node/route/apply.ts';
import { cutoverDomainServers } from '../src/node/route/domain-cutover.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import {
  createDefaultNginxFragmentDriver,
  type NginxFragmentDriver,
  restoreDeploymentRoute,
} from '../src/node/route/driver.ts';
import { foreignConfigFingerprint } from '../src/node/route/fingerprint.ts';
import { planDeploymentRoute } from '../src/node/route/plan.ts';
import { DeploymentRoutePredecessorSchema } from '../src/node/route/schema.ts';
import {
  command,
  reloadNginxFixture,
  selectLoopbackPorts,
} from './fixtures/route-logging-process.ts';

const temporary = temporaryRoots();
const identity = ReleaseObservationIdentitySchema.parse({
  schemaVersion: 1,
  projectId: 'sample',
  deploymentId: 'primary',
  environment: 'production',
});
const role = DeploymentRouteRoleSchema.parse({ id: 'api', targetId: 'api' });

test('domain server edits preserve quoted regex, escapes, empty arguments and all foreign bytes', () => {
  const foreign =
    'map $host $flag { default "{};#"; }\nserver { listen 80; server_name other.example; return 204; }';
  const source = `${foreign}\nserver {\n server_name selected.example "~^foreign\\.example$"; # untouched\n proxy_set_header Connection "";\n location / { return 200; }\n}\n`;
  const expected = source.replace('selected.example', '');
  expect(
    cutoverDomainServers({
      contents: source,
      file: '/fixture.conf',
      domains: ['selected.example'],
    }),
  ).toBe(expected);
  const entries = nginxFileDirectives(source, '/fixture.conf');
  const empty = entries.find((one) => one.directive.name === 'proxy_set_header');
  expect(empty?.directive.args).toEqual(['Connection', '']);
  const string = entries.find((one) => one.directive.name === 'default');
  expect(string?.directive.args).toEqual(['{};#']);
  expect(() =>
    cutoverDomainServers({
      contents: source,
      file: '/fixture.conf',
      domains: ['absent.example'],
    }),
  ).toThrow('declared-names-missing');
  expect(
    cutoverDomainServers({
      contents: `${foreign}\nserver { server_name selected.example; return 200; }`,
      file: '/fixture.conf',
      domains: ['selected.example'],
    }),
  ).toBe(`${foreign}\n`);
});

test('isolated nginx retains foreign regex routing, physical symlink identity and exact rollback', async () => {
  const root = await temporary('domain-cutover-native-');
  const enabled = path.join(root, 'enabled');
  const available = path.join(root, 'available');
  const includeRoot = path.join(root, 'owned');
  await Promise.all([mkdir(enabled), mkdir(available), mkdir(includeRoot)]);
  const port = await selectLoopbackPorts((reserve) => reserve());
  const backend = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) =>
      new Response(`${new URL(request.url).pathname}:${request.headers.get('x-policy')}`),
  });
  const file = path.join(root, 'nginx.conf');
  const pid = path.join(root, 'nginx.pid');
  const errorLog = path.join(root, 'error.log');
  const legacy = path.join(available, 'legacy.conf');
  const link = path.join(enabled, 'legacy.conf');
  const globals = `upstream sample_backend { server 127.0.0.1:${backend.port}; }\n`;
  const foreign = `server { listen 127.0.0.1:${port} default_server; server_name default.example; return 404; }\n`;
  const old = `${globals}${foreign}server { listen 127.0.0.1:${port}; server_name selected.example "~^foreign\\.example$"; location / { proxy_pass http://sample_backend; proxy_set_header X-Policy preserved; } }\n`;
  await writeFile(legacy, old);
  await symlink(legacy, link);
  const proxyInclude = path.join(root, 'proxy.conf');
  await writeFile(
    proxyInclude,
    'proxy_set_header X-Policy preserved;\nproxy_http_version 1.1;\n',
  );
  const conf = `pid ${pid}; error_log ${errorLog} notice; events {} http { access_log off; include ${enabled}/*.conf; include ${includeRoot}/*.conf; }`;
  await writeFile(file, conf);
  const executable = Bun.which('nginx', { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' });
  if (!executable || !backend.port)
    throw new Error('native fixture executable/port unavailable');
  const nginx = (args: string[]) =>
    command(
      [executable, '-p', `${root}/`, '-c', file, ...args],
      args.length === 0
        ? 'The test owns this isolated nginx daemon until its finally block quits it'
        : undefined,
    );
  const driver: NginxFragmentDriver = {
    ...createDefaultNginxFragmentDriver(executable),
    effectiveConfig: async () => {
      const result = await nginx(['-T']);
      return result.exitCode === 0
        ? { status: 'ok', text: result.stdout }
        : { status: 'unavailable', detail: result.stderr };
    },
    test: async () => {
      const result = await nginx(['-t']);
      return result.exitCode === 0 ? { ok: true } : { ok: false, message: result.stderr };
    },
    reload: () => reloadNginxFixture(pid, nginx),
  };
  let started = false;
  /*
   * nginx accepts from the moment its master listens and answers from the moment a worker does; on a
   * host running many test workers that is later than `nginx` returns, and a connection made in the
   * gap is reset. Only a connection that never became an answer is asked again: a status is the answer.
   */
  const request = async (host: string) => {
    let lastFailure: unknown;
    const response = await untilRead(
      () =>
        /* One attempt is bounded too: an accepted connection a busy worker has not answered yet is asked again. */
        fetch(`http://127.0.0.1:${port}/hello`, {
          headers: { Host: host },
          signal: AbortSignal.timeout(2_000),
        }).catch((error: unknown) => {
          lastFailure = error;
          return null;
        }),
      (answer) => answer !== null,
      30_000,
      `nginx answers a request for ${host}`,
    ).catch(async (error: unknown) => {
      const diagnostics = await readFile(errorLog, 'utf8').catch(
        (logError: unknown) => `nginx error log unavailable: ${String(logError)}`,
      );
      throw new Error(
        `Isolated nginx did not answer ${host}; last fetch failure: ${String(lastFailure)}\n${diagnostics}`,
        { cause: error },
      );
    });
    if (response === null) throw new Error('nginx did not answer');
    return { status: response.status, text: await response.text() };
  };
  try {
    expect((await nginx([])).exitCode).toBe(0);
    started = true;
    expect((await request('selected.example')).text).toBe('/hello:preserved');
    expect((await request('foreign.example')).status).toBe(200);
    expect((await request('foreignXexample')).status).toBe(404);
    const effective = await driver.effectiveConfig();
    if (effective.status !== 'ok') throw new Error('fixture unavailable');
    const input = {
      identity,
      stateRoot: path.join(root, 'state'),
      driver,
      ownership: {
        includeRoot,
        exposureAddresses: { public: '127.0.0.1' },
        domainPolicies: [
          NodeRouteDomainPolicySchema.parse({
            identity,
            domains: ['selected.example'],
            proxyPolicies: {
              api: {
                upstreamAlias: 'sample_backend',
                includes: [proxyInclude],
                readTimeout: '3600s',
                sendTimeout: '3600s',
                buffering: false,
              },
            },
          }),
        ],
      },
      plan: planDeploymentRoute({
        identity,
        role,
        binding: {
          domains: ['selected.example'],
          listeners: [{ port, tls: false }],
          upstreamHost: '127.0.0.1',
          upstreamPort: backend.port,
        },
      }),
      expectedForeign: foreignConfigFingerprint(effective.text, includeRoot),
      predecessor: DeploymentRoutePredecessorSchema.parse({
        file: link,
        sha256: createHash('sha256').update(old).digest('hex'),
        scope: 'domain-servers',
      }),
    };
    const outcome = await applyDeploymentRoute(input);
    expect(outcome.status).toBe('installed');
    if (outcome.status !== 'installed') throw new Error(JSON.stringify(outcome));
    expect(await readFile(legacy, 'utf8')).toBe(old.replace('selected.example', ''));
    expect((await lstat(link)).isSymbolicLink()).toBeTrue();
    expect(outcome.checkpoint.retired?.[0]?.file).toBe(legacy);
    expect((await request('selected.example')).text).toBe('/hello:preserved');
    expect((await request('foreign.example')).status).toBe(200);
    expect((await request('foreignXexample')).status).toBe(404);
    await restoreDeploymentRoute({ driver, checkpoint: outcome.checkpoint });
    expect(await readFile(legacy, 'utf8')).toBe(old);
    expect((await lstat(link)).isSymbolicLink()).toBeTrue();
    expect((await request('selected.example')).text).toBe('/hello:preserved');
    expect((await request('foreignXexample')).status).toBe(404);
    const refused = await applyDeploymentRoute({
      ...input,
      ownership: {
        ...input.ownership,
        domainPolicies: [
          NodeRouteDomainPolicySchema.parse({
            identity,
            domains: ['selected.example'],
            proxyPolicies: {
              api: {
                upstreamAlias: 'sample_backend',
                includes: [proxyInclude],
                uriSuffix: '/socket.io/',
              },
            },
          }),
        ],
      },
      plan: planDeploymentRoute({
        identity,
        role,
        binding: {
          domains: ['selected.example'],
          listeners: [{ port, tls: false }],
          upstreamHost: '127.0.0.1',
          upstreamPort: backend.port + 1,
        },
      }),
    });
    expect(refused).toMatchObject({ status: 'refused', reason: 'fragment-unverifiable' });
    expect(await readFile(legacy, 'utf8')).toBe(old);
    const extra = path.join(root, 'extra-listener.conf');
    const extraPort = await selectLoopbackPorts((reserve) => reserve());
    await writeFile(extra, `listen 127.0.0.1:${extraPort};`);
    const closureRefusal = await applyDeploymentRoute({
      ...input,
      ownership: {
        ...input.ownership,
        domainPolicies: [
          NodeRouteDomainPolicySchema.parse({
            identity,
            domains: ['selected.example'],
            serverIncludes: [extra],
            proxyPolicies: {
              api: { upstreamAlias: 'sample_backend', includes: [proxyInclude] },
            },
          }),
        ],
      },
    });
    expect(closureRefusal).toMatchObject({
      status: 'refused',
      reason: 'fragment-unverifiable',
    });
    expect(await readFile(legacy, 'utf8')).toBe(old);
    expect((await request('selected.example')).status).toBe(200);
    const down = old.replace(`:${backend.port};`, `:${backend.port} down;`);
    await writeFile(legacy, down);
    const downText = await driver.effectiveConfig();
    if (downText.status !== 'ok') throw new Error('down fixture unavailable');
    const unavailablePeer = await applyDeploymentRoute({
      ...input,
      expectedForeign: foreignConfigFingerprint(downText.text, includeRoot),
      predecessor: DeploymentRoutePredecessorSchema.parse({
        file: link,
        sha256: createHash('sha256').update(down).digest('hex'),
        scope: 'domain-servers',
      }),
    });
    expect(unavailablePeer).toMatchObject({
      status: 'refused',
      reason: 'fragment-unverifiable',
    });
    expect(await readFile(legacy, 'utf8')).toBe(down);
    await writeFile(legacy, old);
  } finally {
    if (started) await nginx(['-s', 'quit']);
    backend.stop(true);
  }
  // The test's own bound exceeds the 30 s a request may wait for nginx's worker, so a loaded host
  // ends it by the named refusal and not by the runner's clock.
}, 60_000);
