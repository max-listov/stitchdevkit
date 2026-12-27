import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { releaseDeclarationOf } from '../src/app/app-module.ts';
import { bunApi, defineApp, staticSite } from '../src/app/define-app.ts';
import { devStandFromApp } from '../src/dev-stand/from-app.ts';

const tempRoot = temporaryRoots();

const manifest = (name: string, scripts: Record<string, string>) =>
  JSON.stringify({ name, version: '1.0.0', private: true, scripts });

const gates = { check: 'true', lint: 'true', test: 'true' };

/** A repository of these files, with a lockfile and the names its passport gives two targets. */
async function repository(files: Record<string, string>) {
  const root = await tempRoot('sites-');
  const all = {
    'bun.lock': '{}\n',
    '.passport.json': JSON.stringify({
      schemaVersion: 1,
      identity: { project: 'pages', repositoryId: 'example/pages' },
      domain: {
        sites: [
          { domain: 'example.com', environment: 'production', target: 'web' },
          { domain: 'www.example.com', environment: 'production', target: 'web' },
          { domain: 'api.example.com', environment: 'production', target: 'api' },
        ],
      },
    }),
    ...files,
  };
  for (const [file, text] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return root;
}

const oneSite = () =>
  repository({
    'package.json': manifest('pages', {
      ...gates,
      build: 'bun build ./index.html --outdir dist',
    }),
    'index.html': '<h1>one</h1>',
  });

const siteAndServer = () =>
  repository({
    'package.json': manifest('pages', { ...gates, build: 'true' }),
    'src/index.ts': 'export {};\n',
    'site/package.json': manifest('site', { build: 'true' }),
    'site/index.html': '<h1>one</h1>',
  });

const stand = async (candidate: unknown, projectRoot: string) =>
  devStandFromApp({
    candidate,
    projectRoot,
    stateRoot: await tempRoot('stand-state-'),
    policyDir: await tempRoot('stand-policy-'),
    persistReservations: false,
  });

describe('an application of one site', () => {
  const pages = defineApp({ id: 'pages', roles: { web: staticSite() } });

  test('is released as a site: its files, one route, no process', async () => {
    const { staticSiteRelease, managedApplicationRelease } = await releaseDeclarationOf(
      { default: pages },
      await oneSite(),
    );
    expect(managedApplicationRelease).toBeUndefined();
    const project = staticSiteRelease?.project;
    expect(project?.processes).toEqual([]);
    expect(project?.runtimeManifest?.targets).toMatchObject([
      { kind: 'static', id: 'web', serving: { root: 'dist', cleanUrls: true } },
    ]);
    expect(project?.runtimeManifest?.routes).toMatchObject([
      { id: 'web', targetId: 'web' },
    ]);
    expect(staticSiteRelease?.declaration.verification).toMatchObject({
      domain: 'example.com',
      pages: ['/'],
    });
    /* Nothing in the repository speaks of versions, so its releases are named by their commits. */
    expect(project?.productRelease).toBeUndefined();
    expect(project?.productReleaseNotApplicable).toContain('named by its commit');
  });

  test('one word about versions holds a release to all of it', async () => {
    const versioned = async (app: unknown, files: Record<string, string>) => {
      const root = await oneSite();
      for (const [file, text] of Object.entries(files))
        await writeFile(path.join(root, file), text);
      const { staticSiteRelease } = await releaseDeclarationOf({ default: app }, root);
      return staticSiteRelease?.project.productRelease;
    };
    const unit = {
      target: 'production',
      unit: { id: 'pages', manifest: 'package.json' },
    };
    expect(await versioned(pages, { 'CHANGELOG.md': '# Changelog\n' })).toMatchObject(
      unit,
    );
    const summarised = defineApp({
      id: 'pages',
      roles: { web: staticSite() },
      summaryPolicy: 'required',
    });
    expect(await versioned(summarised, {})).toMatchObject(unit);
    const kept: Record<string, unknown> = JSON.parse(
      manifest('pages', { ...gates, build: 'bun build ./index.html --outdir dist' }),
    );
    const release = { kind: 'patch', audience: [], migration: '' };
    expect(
      await versioned(pages, { 'package.json': JSON.stringify({ ...kept, release }) }),
    ).toMatchObject(unit);
  });

  test('is expanded on the node from what the release machine read', async () => {
    const root = await oneSite();
    const there = await releaseDeclarationOf({ default: pages }, root);
    const { appTree } = there;
    if (appTree === undefined) throw new Error('no tree was recorded');
    const here = await releaseDeclarationOf({ default: pages }, '/nowhere', { appTree });
    expect(here.staticSiteRelease?.declaration).toEqual(
      there.staticSiteRelease?.declaration,
    );
  });

  test('refuses what it would ignore, a missing build and a missing address', async () => {
    const release = (app: unknown, root: string) =>
      releaseDeclarationOf({ default: app }, root);
    const root = await oneSite();
    await expect(
      release(
        defineApp({
          id: 'pages',
          roles: { web: staticSite() },
          budget: { memoryMb: 128, cpuPercent: 50 },
          env: { secret: ['TOKEN'] },
        }),
        root,
      ),
    ).rejects.toThrow(/app-site-field-unused.*budget, env\.secret/s);
    await expect(
      release(defineApp({ id: 'pages', roles: { blog: staticSite() } }), root),
    ).rejects.toThrow('app-site-unplaced');
    await expect(
      release(
        defineApp({ id: 'pages', roles: { web: staticSite(), blog: staticSite() } }),
        root,
      ),
    ).rejects.toThrow('app-sites-need-an-application-each');
    const unbuilt = await repository({ 'package.json': manifest('pages', gates) });
    await expect(release(pages, unbuilt)).rejects.toThrow(/app-script-missing.*"build"/s);
  });

  test('is served by Bun on a stand, or by its own dev script', async () => {
    const root = await oneSite();
    const served = await stand(pages, root);
    const [role] = served.declaration.roles;
    expect(role?.command).toEqual({
      executable: 'bun',
      args: ['./**/*.html', '--hostname=127.0.0.1'],
    });
    expect(role?.environment?.PORT).toBe(String(served.issuedPorts.web));
    expect(role?.readiness).toMatchObject({
      url: `http://127.0.0.1:${served.issuedPorts.web}/`,
    });
    expect(served.page?.roleId).toBe('web');

    await writeFile(
      path.join(root, 'package.json'),
      manifest('pages', { ...gates, build: 'true', dev: 'vite' }),
    );
    const scripted = await stand(pages, root);
    expect(scripted.declaration.roles[0]?.command).toEqual({
      executable: 'bun',
      args: ['run', 'dev'],
    });

    const empty = await repository({ 'package.json': manifest('pages', gates) });
    await expect(stand(pages, empty)).rejects.toThrow('index.html');
  });
});

describe('a site beside a server', () => {
  const both = (dir: string) =>
    defineApp({
      id: 'pages',
      roles: { api: bunApi(), web: staticSite({ dir, notFoundPage: '404.html' }) },
    });

  test('is one release: the server is a process, the site is served by the node', async () => {
    const { managedApplicationRelease, staticSiteRelease } = await releaseDeclarationOf(
      { default: both('site') },
      await siteAndServer(),
    );
    expect(staticSiteRelease).toBeUndefined();
    const project = managedApplicationRelease?.project;
    expect(project?.processes).toHaveLength(1);
    expect(project?.runtimeManifest?.targets).toContainEqual(
      expect.objectContaining({
        kind: 'static',
        id: 'web',
        serving: expect.objectContaining({
          root: 'site/dist',
          notFoundPage: '404.html',
        }),
      }),
    );
    expect(project?.runtimeManifest?.routes?.map(({ id }) => id).sort()).toEqual([
      'api',
      'web',
    ]);
    const parts = managedApplicationRelease?.componentGraph.components;
    expect(parts?.find(({ id }) => id === 'web')).toMatchObject({
      inputs: expect.arrayContaining(['site/**']),
      processes: [],
    });
  });

  test('needs a package of its own', async () => {
    await expect(
      releaseDeclarationOf({ default: both('.') }, await siteAndServer()),
    ).rejects.toThrow('app-site-needs-its-package');
  });

  test('is the page a stand opens', async () => {
    const { page, declaration } = await stand(both('site'), await siteAndServer());
    expect(page?.roleId).toBe('web');
    expect(declaration.roles.map(({ id }) => id)).toEqual(['api', 'web']);
  });
});

test('a site has no port of its own to name', () => {
  const input: object = { port: 4000 };
  expect(() => staticSite(input)).toThrow(/role-port-issued-by-node.*has none/s);
});
