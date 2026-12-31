import { expect, test } from 'bun:test';
import { mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { thisAccountName } from '../../src/this-account.ts';
import type { ReleaseProbeContext } from '../src/contract/adapters.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { DeploymentRouteRoleSchema } from '../src/contract/routing.ts';
import { servedDirectory } from '../src/contract/static-site-contract.ts';
import { renderDeploymentRouteFragment } from '../src/node/route/render.ts';
import { createStaticSiteProbe } from '../src/probes/static-site.ts';
import { answeredAddresses, pageAddresses } from '../src/static-site/site-addresses.ts';
import { command, selectLoopbackPorts } from './fixtures/route-logging-process.ts';
import { staticSiteFixture } from './fixtures/static-site.ts';

const tempRoot = temporaryRoots();
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'fixture',
  deploymentId: 'primary',
  environment: 'production',
};
const NGINX_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/** One release of the site: its pages say which release they are. */
async function writeRelease(runtimeRoot: string, name: string): Promise<string> {
  const site = path.join(runtimeRoot, 'releases', name, 'site');
  await mkdir(path.join(site, '_assets'), { recursive: true });
  await mkdir(path.join(site, 'docs'), { recursive: true });
  await writeFile(path.join(site, 'index.html'), `home of ${name}`);
  await writeFile(path.join(site, 'about.html'), `about of ${name}`);
  await writeFile(path.join(site, 'docs/index.html'), `docs of ${name}`);
  await writeFile(path.join(site, '404.html'), `not here in ${name}`);
  await writeFile(
    path.join(site, '_assets/app.3f9a.js'),
    name === 'second' ? 'export default "second";\n' : 'export default 1;\n',
  );
  await writeFile(
    path.join(site, '_assets/site.9b2e.css'),
    'body{margin:0}\n'.repeat(400),
  );
  await writeFile(path.join(site, '_assets/clip.77aa.mp4'), Buffer.alloc(6000, 3));
  await writeFile(
    path.join(site, 'sitemap.xml'),
    '<urlset><url><loc>https://site.invalid/</loc></url><url><loc>https://site.invalid/docs/</loc></url></urlset>',
  );
  return path.join('releases', name);
}

test("a real nginx serves the fragment the node writes: one address per page, the declared caches, the site's own 404, and the next release at the switch of the link with no reload", async () => {
  const root = await tempRoot('static-site-live-');
  const runtimeRoot = path.join(root, 'runtime');
  const first = await writeRelease(runtimeRoot, 'first');
  const second = await writeRelease(runtimeRoot, 'second');
  await symlink(first, path.join(runtimeRoot, 'current'));
  const serving = {
    root: 'site',
    cleanUrls: true,
    immutablePrefixes: ['/_assets/'],
    notFoundPage: '404.html',
  };
  const executable = Bun.which('nginx', { PATH: NGINX_PATH });
  if (!executable) throw new Error('native nginx fixture executable unavailable');
  const nginxConfig = path.join(root, 'nginx.conf');
  const nginx = (args: string[]) =>
    command(
      [executable, '-p', `${root}/`, '-c', nginxConfig, ...args],
      args.length === 0
        ? 'the isolated nginx daemon is stopped by the fixture finally block'
        : undefined,
    );
  /* A port is chosen free and bound a moment later; a start that lost it is made again on another. */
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
    '2',
    '-subj',
    '/CN=site.invalid',
    '-addext',
    'subjectAltName=DNS:site.invalid',
  ]);
  expect(issued.exitCode).toBe(0);
  const configure = async () => {
    const { port, tlsPort } = await selectLoopbackPorts((reserve) => ({
      port: reserve(),
      tlsPort: reserve(),
    }));
    const rendered = renderDeploymentRouteFragment({
      identity,
      role: DeploymentRouteRoleSchema.parse({
        id: 'web',
        targetId: 'site',
        tls: { owner: 'external', certificateFile, keyFile },
      }),
      binding: {
        domains: ['site.invalid'],
        listeners: [
          { port, tls: false },
          { port: tlsPort, tls: true },
        ],
        upstreamHost: '127.0.0.1',
        serving: {
          directory: servedDirectory(runtimeRoot, serving),
          cleanUrls: serving.cleanUrls,
          immutablePrefixes: serving.immutablePrefixes,
          notFoundPage: serving.notFoundPage,
        },
      },
      exposure: 'localhost',
      bindAddress: '127.0.0.1',
    });
    await writeFile(path.join(root, 'site.conf'), rendered.contents);
    await writeFile(
      nginxConfig,
      `${process.getuid?.() === 0 ? `user ${thisAccountName()};` : ''} pid ${root}/nginx.pid; error_log ${root}/nginx-error.log; events { worker_connections 64; }
http { access_log off; client_body_temp_path ${root}/body; proxy_temp_path ${root}/proxy; fastcgi_temp_path ${root}/fastcgi; uwsgi_temp_path ${root}/uwsgi; scgi_temp_path ${root}/scgi; types { text/html html; application/javascript js; text/css css; video/mp4 mp4; }
include ${root}/site.conf;
}`,
    );
    return { port, tlsPort };
  };
  let { port, tlsPort } = await configure();
  let started = false;
  try {
    expect((await nginx(['-t'])).exitCode).toBe(0);
    let start = await nginx([]);
    for (
      let attempt = 1;
      start.exitCode !== 0 && attempt < 3 && /Address already in use/.test(start.stderr);
      attempt += 1
    ) {
      ({ port, tlsPort } = await configure());
      start = await nginx([]);
    }
    expect(start.exitCode).toBe(0);
    started = true;
    const get = (address: string) =>
      fetch(`http://127.0.0.1:${port}${address}`, {
        headers: { Host: 'site.invalid' },
        redirect: 'manual',
        keepalive: false,
      });
    const page = async (address: string) => {
      const response = await get(address);
      return {
        status: response.status,
        body: await response.text(),
        cache: response.headers.get('cache-control'),
        location: response.headers.get('location'),
      };
    };

    expect(await page('/')).toMatchObject({ status: 200, body: 'home of first' });
    /* One address per page: the name without its extension, and the directory by its slash. */
    expect(await page('/about')).toMatchObject({
      status: 200,
      body: 'about of first',
      cache: 'no-cache',
    });
    expect(await page('/docs/')).toMatchObject({ status: 200, body: 'docs of first' });
    expect((await page('/about.html')).status).toBe(301);
    expect((await page('/about.html?from=mail')).location).toEndWith('/about?from=mail');
    expect((await page('/docs/index.html')).location).toEndWith('/docs/');
    expect((await page('/index.html')).location).toEndWith('/');
    /*
     * The addresses a release compares before its files travel are the ones this server answers:
     * every address `pageAddresses` gives a page answers 200 with that page, and an address it
     * does not give does not.
     */
    const rules = {
      cleanUrls: true,
      immutablePrefixes: ['/_assets/'],
      notFoundPage: '404.html',
    };
    const pages = {
      'index.html': 'home',
      'about.html': 'about',
      'docs/index.html': 'docs',
    };
    for (const [file, body] of Object.entries(pages))
      for (const address of pageAddresses(file, rules))
        expect(await page(address)).toMatchObject({
          status: 200,
          body: `${body} of first`,
        });
    const answered = answeredAddresses(Object.keys(pages), rules);
    for (const address of ['/about/', '/docs/index.html', '/about.html', '/404.html'])
      if (!answered.has(address)) expect((await page(address)).status).not.toBe(200);
    /* A file named after its content is kept by the browser; every page is revalidated. */
    expect(await page('/_assets/app.3f9a.js')).toMatchObject({
      status: 200,
      cache: 'public, max-age=31536000, immutable',
    });
    /*
     * Text travels compressed by the fragment's own word — the nginx above states no compression
     * at all — and media, already compressed, travels as it is.
     */
    const encoding = async (address: string) =>
      (
        await fetch(`http://127.0.0.1:${port}${address}`, {
          headers: { Host: 'site.invalid', 'Accept-Encoding': 'gzip' },
          keepalive: false,
          decompress: false,
        })
      ).headers.get('content-encoding');
    expect(await encoding('/_assets/site.9b2e.css')).toBe('gzip');
    expect(await encoding('/_assets/clip.77aa.mp4')).toBeNull();
    /* An address the site does not hold answers 404 with the site's own page. */
    expect(await page('/nothing-here')).toMatchObject({
      status: 404,
      body: 'not here in first',
      cache: 'no-cache',
    });
    /* The absence of an asset is not kept: a return that puts it back is seen at the next request. */
    expect(await page('/_assets/gone.js')).toMatchObject({
      status: 404,
      cache: 'no-cache',
    });

    /*
     * The probe a release runs after its switch, against this listener: every page it is given
     * and the sample of files, by the name of the site, over TLS with the certificate verified.
     */
    const { project } = await staticSiteFixture();
    const context = (release: string): ReleaseProbeContext => ({
      project,
      sha: 'a'.repeat(40),
      releaseRoot: path.join(runtimeRoot, release),
      stateRoot: path.join(root, 'state'),
      environment: {},
      processBindings: {},
    });
    const probe = (pages: string[], files: string[], overTls = true) =>
      createStaticSiteProbe({
        id: 'site',
        targetId: 'site',
        domain: 'site.invalid',
        tls: overTls,
        port: overTls ? tlsPort : port,
        certificateAuthorityFile: certificateFile,
        pages,
        sitemap: 'sitemap.xml',
        files,
      });
    await expect(
      probe(['/', '/about'], ['/_assets/app.3f9a.js']).verify(context(first)),
    ).resolves.toBeUndefined();
    await expect(probe(['/'], [], false).verify(context(first))).resolves.toBeUndefined();
    /* Every address that failed is named with what it answered: a page that is gone, one that
       redirects, a file the release does not hold. */
    await expect(
      probe(['/', '/lost', '/about.html'], ['/_assets/absent.js']).verify(context(first)),
    ).rejects.toThrow(
      `static-site-probe: 3 of 5 addresses of site.invalid failed on https://127.0.0.1:${tlsPort}: /_assets/absent.js is not a file of the release; /about.html answered 301`,
    );
    await expect(probe(['/', '/lost'], []).verify(context(first))).rejects.toThrow(
      '/lost answered 404',
    );
    /* A file served at another length than the release holds: the node serves the first release
       while the probe is given the second, whose asset is longer. */
    await expect(
      probe(['/'], ['/_assets/app.3f9a.js']).verify(context(second)),
    ).rejects.toThrow(
      '/_assets/app.3f9a.js is served as 18 bytes, and the release holds 25',
    );
    /* A sitemap index names sitemaps, not pages: the pages of each one it names are asked for. */
    await writeFile(
      path.join(runtimeRoot, first, 'site/sitemap-index.xml'),
      '<sitemapindex><sitemap><loc>https://site.invalid/sitemap.xml</loc></sitemap></sitemapindex>',
    );
    await writeFile(path.join(runtimeRoot, first, 'site/empty.xml'), '<urlset></urlset>');
    const bySitemap = (sitemap: string) =>
      createStaticSiteProbe({
        id: 'site',
        targetId: 'site',
        domain: 'site.invalid',
        tls: false,
        port,
        sitemap,
        files: ['/_assets/app.3f9a.js'],
      }).verify(context(first));
    await expect(bySitemap('sitemap-index.xml')).resolves.toBeUndefined();
    await rm(path.join(runtimeRoot, first, 'site/docs'), { recursive: true });
    await expect(bySitemap('sitemap-index.xml')).rejects.toThrow('/docs/ answered 404');
    await mkdir(path.join(runtimeRoot, first, 'site/docs'));
    await writeFile(
      path.join(runtimeRoot, first, 'site/docs/index.html'),
      'docs of first',
    );
    /* A probe that would ask for nothing does not pass for having found no fault. */
    await expect(bySitemap('empty.xml')).rejects.toThrow(
      'static-site-probe: empty.xml names no page of site.invalid',
    );

    /* The certificate is verified against the name: an authority that did not issue it refuses. */
    await expect(
      createStaticSiteProbe({
        id: 'site',
        targetId: 'site',
        domain: 'site.invalid',
        tls: true,
        port: tlsPort,
        pages: ['/'],
      }).verify(context(first)),
    ).rejects.toThrow('/ did not answer');

    /* The activation: one rename of the link. Nothing is reloaded, and the next request is the new release. */
    await symlink(second, path.join(runtimeRoot, 'current.next'));
    await rename(
      path.join(runtimeRoot, 'current.next'),
      path.join(runtimeRoot, 'current'),
    );
    expect(await page('/about')).toMatchObject({ status: 200, body: 'about of second' });
    expect(await page('/nothing-here')).toMatchObject({
      status: 404,
      body: 'not here in second',
    });
  } finally {
    if (started) await nginx(['-s', 'quit']);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
