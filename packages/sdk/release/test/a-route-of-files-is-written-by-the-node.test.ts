import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import { runtimeRouteDestination } from '../src/contract/static-site.ts';
import { installActivationRoutes } from '../src/engine/stages/activate-routes.ts';
import { effectiveNginxServers } from '../src/node/nginx/nginx-effective-logging.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import type { NginxFragmentDriver } from '../src/node/route/driver.ts';
import { placementsFromPassport } from '../src/release/passport-read.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import { staticSiteFixture } from './fixtures/static-site.ts';

const temporary = temporaryRoots();
const identity = ReleaseObservationIdentitySchema.parse({
  schemaVersion: 1,
  projectId: 'fixture',
  deploymentId: 'primary',
  environment: 'production',
});
const site = { domain: 'site.invalid', environment: 'production', target: 'site' };

/** nginx as the node drives it: fragments in memory, and the effective text is what was written. */
function nginx() {
  const files = new Map<string, string>();
  const calls: string[] = [];
  const driver: NginxFragmentDriver = {
    readFragment: async (file) => files.get(file) ?? null,
    writeFragment: async (file, text) => {
      files.set(file, text);
    },
    removeFragment: async (file) => {
      files.delete(file);
    },
    effectiveConfig: async () => ({
      status: 'ok',
      text: [...files]
        .map(([file, text]) => `# configuration file ${file}:\n${text}`)
        .join('\n'),
    }),
    test: async () => ({ ok: true }),
    reload: async () => {
      calls.push('reload');
    },
  };
  return { driver, files, calls };
}

async function sealed(sites: readonly unknown[]) {
  const { project, fixture } = await staticSiteFixture({
    sites,
    routes: [{ id: 'web', targetId: 'site' }],
  });
  return createProductionRuntimeManifest({
    project,
    repositoryId: 'owner/site',
    /* Read as a release reads them: a site of files carries no port. */
    placements: placementsFromPassport({ domain: { sites } }, '.passport.json'),
    releaseSha: fixture.sha,
    previousSha: null,
  });
}

test('a route to files is sealed with the directory and its serving, and no upstream', async () => {
  const manifest = await sealed([site]);
  expect(manifest?.routes).toEqual([
    {
      id: 'web',
      targetId: 'site',
      pathPrefix: '/',
      exposure: null,
      tls: { owner: 'none' },
      domains: ['site.invalid'],
      listeners: [{ port: 80, tls: false }],
      serving: {
        root: 'site',
        cleanUrls: true,
        immutablePrefixes: ['/_assets/'],
        notFoundPage: '404.html',
      },
    },
  ]);
  const route = manifest?.routes[0];
  if (!route) throw new Error('the manifest sealed no route');
  expect(runtimeRouteDestination(route, '/srv/site')).toBe(
    'file:///srv/site/current/site',
  );
});

test('a site of files that names a port is refused by name: files hold none', async () => {
  await expect(sealed([{ ...site, port: 3000 }])).rejects.toThrow(
    'runtime-placement-static-port: the passport gives site.invalid port 3000, and site is files of this release, served by the node without a port. Delete port from the site',
  );
});

test('the node writes a fragment that serves the release link, and reads it back as that directory', async () => {
  const manifest = await sealed([site]);
  const host = nginx();
  const stateRoot = await temporary('static-route-');
  const outcomes = await installActivationRoutes({
    identity,
    manifest: { routes: manifest?.routes ?? [] },
    issuedPorts: {},
    runtimeRoot: '/srv/site',
    ownership: {
      includeRoot: '/etc/stitchdevkit/nginx',
      exposureAddresses: { public: '0.0.0.0' },
      credentialRoots: [],
      domainPolicies: [
        NodeRouteDomainPolicySchema.parse({ identity, domains: ['site.invalid'] }),
      ],
    },
    driver: host.driver,
    stateRoot,
  });
  expect(outcomes.map((outcome) => outcome.status)).toEqual(['installed']);
  const installed = outcomes[0];
  if (installed?.status !== 'installed') throw new Error('the route was not installed');
  expect(installed.fragment.upstream).toBe('file:///srv/site/current/site');
  const text = [...host.files.values()].join('\n');
  expect(text).toContain('root /srv/site/current/site;');
  expect(text).toContain('try_files $uri $uri.html $uri/index.html =404;');
  expect(text).toContain('location ^~ /_assets/ {');
  /* Kept for good only when served: no `always`, so a 404 under the prefix is not pinned. */
  expect(text).toContain(
    'add_header Cache-Control "public, max-age=31536000, immutable";',
  );
  expect(text).toContain('open_file_cache off;');
  expect(text).toContain('add_header Cache-Control "no-cache" always;');
  expect(text).toContain('error_page 404 @not-found;');
  expect(text).toContain('try_files /404.html =404;');
  expect(text).not.toContain('proxy_pass');
  /* Read back with the grammar that reads the machine: one server, one served directory. */
  const servers = effectiveNginxServers(text);
  expect(servers.map((server) => server.served)).toEqual([
    ['file:///srv/site/current/site'],
  ]);
  expect(servers[0]?.upstreams).toEqual([]);
  expect(host.calls).toEqual(['reload']);
});

test('a route of files with no runtime root to serve from is refused, not rendered with a guess', async () => {
  const manifest = await sealed([site]);
  await expect(
    installActivationRoutes({
      identity,
      manifest: { routes: manifest?.routes ?? [] },
      issuedPorts: {},
      ownership: {
        includeRoot: '/etc/stitchdevkit/nginx',
        exposureAddresses: { public: '0.0.0.0' },
        credentialRoots: [],
        domainPolicies: [
          NodeRouteDomainPolicySchema.parse({ identity, domains: ['site.invalid'] }),
        ],
      },
      driver: nginx().driver,
    }),
  ).rejects.toThrow('static-route-runtime-root-unknown');
});

test('a path that a server would read as more than a path is refused where it is declared, and again by the node', async () => {
  for (const root of [
    '$http_x_root',
    'site;evil',
    'site dir',
    '../site',
    '/site',
    'site/../x',
    '.hidden',
  ])
    await expect(
      staticSiteFixture({ serving: { root } }),
      `root ${root}`,
    ).rejects.toThrow('a served path is plain segments');
  for (const notFoundPage of ['$uri', '/404.html', '404.html;'])
    await expect(
      staticSiteFixture({ serving: { root: 'site', notFoundPage } }),
      `notFoundPage ${notFoundPage}`,
    ).rejects.toThrow('a served path is plain segments');
  /* The node holds the same line for the directory it composes: a runtime root with a variable in it. */
  const manifest = await sealed([site]);
  expect(
    await installActivationRoutes({
      identity,
      manifest: { routes: manifest?.routes ?? [] },
      issuedPorts: {},
      runtimeRoot: '/srv/$host',
      ownership: {
        includeRoot: '/etc/stitchdevkit/nginx',
        exposureAddresses: { public: '0.0.0.0' },
        credentialRoots: [],
        domainPolicies: [
          NodeRouteDomainPolicySchema.parse({ identity, domains: ['site.invalid'] }),
        ],
      },
      driver: nginx().driver,
    }).catch((error: unknown) => String(error)),
  ).toContain('a served directory cannot contain');
});
