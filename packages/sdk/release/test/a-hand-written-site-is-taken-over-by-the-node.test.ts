import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { thisAccountName } from '../../src/this-account.ts';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import { RuntimeRouteSchema } from '../src/contract/routing.ts';
import { installActivationRoutes } from '../src/engine/stages/activate-routes.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import {
  createDefaultNginxFragmentDriver,
  type NginxFragmentDriver,
  restoreDeploymentRoute,
} from '../src/node/route/driver.ts';
import {
  command,
  reloadNginxFixture,
  selectLoopbackPorts,
} from './fixtures/route-logging-process.ts';

const temporary = temporaryRoots();
const identity = ReleaseObservationIdentitySchema.parse({
  schemaVersion: 1,
  projectId: 'landing',
  deploymentId: 'primary',
  environment: 'production',
});

test("a site somebody served by hand becomes the node's in one transaction: the reviewed vhost is retired, the next release finds nothing to take over, and a return restores the bytes", async () => {
  const root = await temporary('static-takeover-');
  const enabled = path.join(root, 'sites-enabled');
  const includeRoot = path.join(root, 'owned');
  const runtimeRoot = path.join(root, 'srv/landing');
  const oldSite = path.join(root, 'old-site');
  await Promise.all([
    mkdir(enabled),
    mkdir(includeRoot),
    mkdir(path.join(runtimeRoot, 'current/dist'), { recursive: true }),
    mkdir(oldSite),
  ]);
  await writeFile(path.join(oldSite, 'index.html'), 'served by hand');
  await writeFile(
    path.join(runtimeRoot, 'current/dist/index.html'),
    'served by the node',
  );
  const port = await selectLoopbackPorts((reserve) => reserve());
  const pid = path.join(root, 'nginx.pid');
  const legacy = path.join(enabled, 'landing.conf');
  /* The vhost as a person wrote it: a root, a try_files, and a neighbour in the same file. */
  const handWritten = `server { listen 127.0.0.1:${port} default_server; server_name neighbour.invalid; return 404; }
server {
    listen 127.0.0.1:${port};
    server_name landing.invalid;
    root ${oldSite};
    location / { try_files $uri $uri.html $uri/ =404; }
}
`;
  await writeFile(legacy, handWritten);
  const file = path.join(root, 'nginx.conf');
  await writeFile(
    file,
    `${process.getuid?.() === 0 ? `user ${thisAccountName()};` : ''} pid ${pid}; error_log ${root}/error.log notice; events {} http { access_log off; client_body_temp_path ${root}/body; proxy_temp_path ${root}/proxy; fastcgi_temp_path ${root}/fastcgi; uwsgi_temp_path ${root}/uwsgi; scgi_temp_path ${root}/scgi; include ${enabled}/*.conf; include ${includeRoot}/*.conf; }\n`,
  );
  const executable = Bun.which('nginx', { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' });
  if (!executable) throw new Error('native nginx fixture executable unavailable');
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
  const served = async (host: string) => {
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { Host: host },
      keepalive: false,
    });
    return { status: response.status, body: await response.text() };
  };
  const route = RuntimeRouteSchema.parse({
    id: 'web',
    targetId: 'site',
    domains: ['landing.invalid'],
    listeners: [{ port, tls: false }],
    serving: { root: 'dist' },
  });
  const install = (
    predecessor: { file: string; sha256: string; acceptedLosses?: string[] } | null,
    declaredIncludeRoot = includeRoot,
  ) =>
    installActivationRoutes({
      identity,
      manifest: { routes: [route] },
      issuedPorts: {},
      runtimeRoot,
      ownership: {
        includeRoot: declaredIncludeRoot,
        exposureAddresses: { public: '127.0.0.1' },
        credentialRoots: [],
        domainPolicies: [
          NodeRouteDomainPolicySchema.parse({
            identity,
            domains: ['landing.invalid'],
            ...(predecessor
              ? { predecessor: { ...predecessor, scope: 'domain-servers' } }
              : {}),
          }),
        ],
      },
      driver,
      stateRoot: path.join(root, 'state'),
    });
  const reviewed = {
    file: legacy,
    sha256: createHash('sha256').update(handWritten).digest('hex'),
  };
  let started = false;
  try {
    expect((await nginx([])).exitCode).toBe(0);
    started = true;
    expect(await served('landing.invalid')).toEqual({
      status: 200,
      body: 'served by hand',
    });

    /* No grant names the vhost: the node does not write over a domain somebody else serves. */
    expect(await install(null)).toMatchObject([
      { status: 'refused', reason: 'domain-ownership-undeclared' },
    ]);
    /* A grant that names other bytes than the ones on disk was reviewed against another file. */
    expect(await install({ ...reviewed, sha256: 'f'.repeat(64) })).toMatchObject([
      { status: 'refused', reason: 'foreign-config-changed' },
    ]);
    expect(await readFile(legacy, 'utf8')).toBe(handWritten);
    expect(await served('landing.invalid')).toEqual({
      status: 200,
      body: 'served by hand',
    });

    const taken = await install(reviewed);
    expect(taken.map((outcome) => outcome.status)).toEqual(['installed']);
    expect(await served('landing.invalid')).toEqual({
      status: 200,
      body: 'served by the node',
    });
    /* The neighbour in the same file is where it was, and only the reviewed server is gone. */
    expect(await served('neighbour.invalid')).toMatchObject({ status: 404 });
    const afterTakeover = await readFile(legacy, 'utf8');
    expect(afterTakeover).toContain('server_name neighbour.invalid;');
    expect(afterTakeover).not.toContain('landing.invalid');

    /* The next release carries the same grant and finds no vhost left to take over. */
    expect((await install(reviewed)).map((outcome) => outcome.status)).toEqual([
      'installed',
    ]);
    /* The include directory is the same directory however the profile spells it. */
    expect(
      (await install(reviewed, `${includeRoot}/`)).map((outcome) => outcome.status),
    ).toEqual(['installed']);
    expect(await readFile(legacy, 'utf8')).toBe(afterTakeover);
    expect(await served('landing.invalid')).toMatchObject({ body: 'served by the node' });

    /* A return of the first installation puts the person's bytes back, exactly. */
    const first = taken[0];
    if (first?.status !== 'installed') throw new Error('the takeover was not installed');
    await restoreDeploymentRoute({ driver, checkpoint: first.checkpoint });
    expect(await readFile(legacy, 'utf8')).toBe(handWritten);
    expect(await served('landing.invalid')).toEqual({
      status: 200,
      body: 'served by hand',
    });

    /*
     * A vhost that did something no field of the grant carries is not taken over silently: the
     * takeover is refused before a byte changes, and goes through once the grant accepts the loss.
     */
    const framed = handWritten.replace(
      '    root ',
      '    add_header X-Frame-Options DENY;\n    root ',
    );
    await writeFile(legacy, framed);
    const reviewedFramed = {
      file: legacy,
      sha256: createHash('sha256').update(framed).digest('hex'),
    };
    const lossy = await install(reviewedFramed);
    expect(lossy).toMatchObject([
      { status: 'refused', reason: 'predecessor-parity-lost' },
    ]);
    expect(lossy[0]?.status === 'refused' ? lossy[0].detail : '').toContain(
      'add_header X-Frame-Options DENY',
    );
    expect(await readFile(legacy, 'utf8')).toBe(framed);
    /* A vhost changed since its review is refused by that cause, before what it would lose is read. */
    expect(await install({ ...reviewedFramed, sha256: 'f'.repeat(64) })).toMatchObject([
      { status: 'refused', reason: 'foreign-config-changed' },
    ]);
    expect(
      (
        await install({
          ...reviewedFramed,
          acceptedLosses: ['add_header X-Frame-Options DENY'],
        })
      ).map((outcome) => outcome.status),
    ).toEqual(['installed']);
    expect(await served('landing.invalid')).toMatchObject({ body: 'served by the node' });
  } finally {
    if (started) await nginx(['-s', 'quit']);
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
