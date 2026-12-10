import { expect, test } from 'bun:test';
import { mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { git } from '../../../../test/fixtures/git.ts';
import { createStaticSupervisor } from '../src/adapters/static.ts';
import { ProductionRuntimeManifestDeclarationSchema } from '../src/contract/runtime-manifest.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { initializeProductReleaseRegistry } from '../src/product/product-release-registry.ts';
import { readProductionRuntimeManifest } from '../src/runtime/manifest.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { runRelease } from './fixtures/release-without-pm2.ts';
import { staticSiteFixture } from './fixtures/static-site.ts';
import { createReleaseFixture } from './project-fixture.ts';

test('a project that serves files declares no process, and the supervisor that runs none', async () => {
  const fixture = await createReleaseFixture();
  expect(() => boundReleaseProject({ ...fixture.project, processes: [] })).toThrow(
    'release project declares no process',
  );
  expect(() =>
    boundReleaseProject({
      ...fixture.project,
      processes: [],
    }),
  ).toThrow('release project declares no process');
  expect(() =>
    boundReleaseProject({
      ...fixture.project,
      processSupervisor: createStaticSupervisor(),
    }),
  ).toThrow('static-supervisor-runs-nothing');
});

test('a release of files is prepared, activated by one switch of the link and verified, with no process in its evidence', async () => {
  const { fixture, options } = await staticSiteFixture();
  await runRelease(options);
  const layout = createReleaseLayout(options);
  expect(await readlink(layout.currentLink)).toBe(`releases/${options.sha}`);
  expect(await readFile(path.join(layout.currentLink, 'site/index.html'), 'utf8')).toBe(
    '<h1>home</h1>',
  );
  const metadata = await readReleaseMetadata(layout);
  expect(metadata.processActivation?.selectedProcesses).toEqual([]);
  expect(metadata.processActivation?.progress?.currentSwitch).toBe('completed');
  expect(metadata.processActivation?.progress?.activationCompleted).toBe(true);
  expect(fixture.sha).toBe(options.sha);
});

/** The next commit of the fixture, released as a deployment after the first. */
async function advance(
  fixture: Awaited<ReturnType<typeof staticSiteFixture>>['fixture'],
  options: ReleaseOptions,
  name: string,
): Promise<ReleaseOptions> {
  await writeFile(path.join(fixture.publisherRoot, `${name}.txt`), `${name}\n`);
  await git(fixture.publisherRoot, 'add', `${name}.txt`);
  await git(fixture.publisherRoot, 'commit', '-m', name);
  await git(fixture.publisherRoot, 'push', 'origin', 'main');
  const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
  const rehearsal = ReleaseOptionsSchema.parse({ ...options, sha, command: 'rehearse' });
  await runRelease(rehearsal);
  const receipt = z
    .looseObject({ candidateDigest: z.string() })
    .parse(
      JSON.parse(
        await readFile(createReleaseLayout(rehearsal).rehearsalReceiptPath, 'utf8'),
      ),
    );
  return ReleaseOptionsSchema.parse({
    ...options,
    sha,
    command: 'deploy',
    candidateDigest: receipt.candidateDigest,
  });
}

test('a release whose pages do not answer is returned to the one before by the link, and a retained release is brought back by its SHA', async () => {
  const refused = new Set<string>();
  const asked: string[] = [];
  const { fixture, options } = await staticSiteFixture({
    retainedReleases: 3,
    probes: [
      {
        id: 'pages',
        phase: 'post-activation',
        async verify(context) {
          /* What the node serves when the probe runs: the release the link names. */
          asked.push(
            await readFile(
              path.join(context.project.runtimeRoot ?? '', 'current/site/about.html'),
              'utf8',
            ),
          );
          if (refused.has(context.sha)) throw new Error('/about answered 404');
          return undefined;
        },
      },
    ],
  });
  await runRelease(options);
  const layout = createReleaseLayout(options);
  expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);

  const broken = await advance(fixture, options, 'broken');
  refused.add(broken.sha);
  await expect(runRelease(broken)).rejects.toThrow('/about answered 404');
  /* The probe saw the broken release served; the link is back on the release before it. */
  expect(asked).toContain(`<h1>about ${broken.sha}</h1>`);
  expect(await getActiveReleaseSha(layout)).toBe(fixture.sha);
  expect(await readlink(layout.currentLink)).toBe(`releases/${fixture.sha}`);
  const attempt = ReleaseAttemptSchema.parse(
    JSON.parse(await readFile(createReleaseLayout(broken).attemptReportPath, 'utf8')),
  );
  expect(attempt.recovery).toBe('rolled-back');

  const next = await advance(fixture, options, 'next');
  await runRelease(next);
  expect(await getActiveReleaseSha(layout)).toBe(next.sha);
  expect(await readFile(path.join(layout.currentLink, 'site/about.html'), 'utf8')).toBe(
    `<h1>about ${next.sha}</h1>`,
  );

  /* The first release is retained, and a rollback names it by its SHA. */
  await runRelease(
    ReleaseOptionsSchema.parse({
      ...options,
      command: 'rollback',
      sha: fixture.sha,
      plan: undefined,
      expectedCurrent: next.sha,
    }),
  );
  expect(await readlink(layout.currentLink)).toBe(`releases/${fixture.sha}`);
}, 60_000);

test('a release with a route to its files seals the route in its manifest and activates: the route is bound to no process', async () => {
  const { options } = await staticSiteFixture({
    sites: [{ domain: 'site.invalid', environment: 'production', target: 'site' }],
    routes: [{ id: 'web', targetId: 'site' }],
  });
  await runRelease(options);
  const layout = createReleaseLayout(options);
  const manifest = await readProductionRuntimeManifest(layout);
  expect(manifest?.targets.map((target) => target.kind)).toEqual(['static']);
  expect(
    manifest?.routes.map((route) => [route.id, route.serving?.root, route.upstream]),
  ).toEqual([['web', 'site', undefined]]);
  expect(await getActiveReleaseSha(layout)).toBe(options.sha);
});

test('a first release that fails its probe is served by nobody: there is no release before it, so the link is taken away', async () => {
  const { options } = await staticSiteFixture({
    probes: [
      {
        id: 'pages',
        phase: 'post-activation',
        async verify() {
          throw new Error('/ answered 404');
        },
      },
    ],
  });
  await expect(runRelease(options)).rejects.toThrow('/ answered 404');
  const layout = createReleaseLayout(options);
  expect(await getActiveReleaseSha(layout)).toBeNull();
  const attempt = ReleaseAttemptSchema.parse(
    JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
  );
  expect(attempt.recovery).toBe('rolled-back');
});

test('a static-only supervisor refuses processes and a process supervisor refuses static-only manifests, while hybrid targets are admitted', async () => {
  const { fixture, project } = await staticSiteFixture();
  const declared = project.runtimeManifest;
  const target = declared?.targets[0];
  if (!declared || !target) throw new Error('the fixture declares no target');
  const manifest = (targets: unknown[]) =>
    ProductionRuntimeManifestDeclarationSchema.parse({
      policy: declared.policy,
      targets,
      routes: [],
    });
  const running = {
    kind: 'systemd',
    id: 'api',
    unit: 'fixture-api.service',
    lifecycle: 'continuous',
    criticality: 'critical',
    probes: [],
    resourceBudget: { memoryMb: 128, cpuPercent: 50 },
  };
  /* A target that runs under the supervisor that runs nothing. */
  expect(() =>
    boundReleaseProject({
      ...project,
      runtimeManifest: manifest([target, running]),
    }),
  ).toThrow('static-supervisor-serves-static-targets: api (systemd)');
  /* Only static targets under a supervisor that runs processes. */
  expect(() =>
    boundReleaseProject({
      ...fixture.project,
      observation: project.observation,
      runtimeManifest: manifest([target]),
    }),
  ).toThrow('static-target-needs-static-supervisor: site');
  /* A static target alongside a supervised process target is allowed for hybrid releases. */
  expect(() =>
    boundReleaseProject({
      ...fixture.project,
      observation: project.observation,
      runtimeManifest: manifest([running, target]),
    }),
  ).not.toThrow();
  /* A database beside files. */
  expect(() =>
    boundReleaseProject({
      ...project,
      database: fixture.project.database,
    }),
  ).toThrow('static-supervisor-has-no-database');
});

test('a static site release with CalVer productRelease seals the version and exposes it in host-apps-snapshot/v3', async () => {
  const { fixture, project, options } = await staticSiteFixture({
    sites: [{ domain: 'site.invalid', environment: 'production', target: 'site' }],
    routes: [{ id: 'web', targetId: 'site' }],
  });
  const registryFile = path.join(
    fixture.root,
    'state/runtime/product-release-registry.json',
  );
  await mkdir(path.dirname(registryFile), { recursive: true });
  await initializeProductReleaseRegistry(registryFile);
  const manifestData: object = await Bun.file(
    path.join(fixture.publisherRoot, 'package.json'),
  ).json();
  await writeFile(
    path.join(fixture.publisherRoot, 'package.json'),
    JSON.stringify({
      ...manifestData,
      version: '2026.11.25.1',
      release: { kind: 'patch', audience: [], migration: '' },
    }),
  );
  await writeFile(
    path.join(fixture.publisherRoot, 'CHANGELOG.md'),
    '## 2026.11.25.1\n\nPublish static site with calendar version.\n\n- Publish static site with calendar version.\n',
  );
  await git(fixture.publisherRoot, 'add', 'package.json', 'CHANGELOG.md');
  await git(fixture.publisherRoot, 'commit', '-m', 'release 2026.11.25.1');
  await git(fixture.publisherRoot, 'tag', '-a', 'v2026.11.25.1', '-m', '2026.11.25.1');
  await git(fixture.publisherRoot, 'push', 'origin', 'main', 'v2026.11.25.1');
  const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');

  const versionedProject = boundReleaseProject({
    ...project,
    productRelease: {
      unit: {
        id: project.id,
        kind: 'application',
        manifest: 'package.json',
        tagPrefix: 'v',
        changelog: 'CHANGELOG.md',
        shippingPaths: ['scripts', 'bun.lock'],
        targets: ['production'],
        members: [],
        versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
      },
      registryFile,
      target: 'production',
    },
  });
  const versionedOptions = ReleaseOptionsSchema.parse({
    ...options,
    project: versionedProject,
    sha,
  });
  await runRelease(versionedOptions);

  const layout = createReleaseLayout(versionedOptions);
  const manifest = await readProductionRuntimeManifest(layout);
  expect(manifest?.productRelease?.release.version).toBe('2026.11.25.1');
  if (!manifest) throw new Error('expected sealed runtime manifest');

  const catalogFile = path.join(fixture.root, 'apps/catalog.json');
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot: layout.runtimeRoot,
    manifest,
    registeredAt: '2026-11-25T07:00:00.000Z',
  });
  const neverAsked: HostAppsDriver = {
    async observe(unit) {
      throw new Error(`static target must not call systemd observe: ${unit}`);
    },
    async restart() {},
    async journal() {
      return { status: 'ok', lines: [], cursor: 'cursor' };
    },
    async proveBoot() {
      return true;
    },
    async start() {},
    async probe() {
      return true;
    },
  };
  const operator = createHostAppsOperator({
    catalogFile,
    driver: neverAsked,
    readUptimeSeconds: async () => 1,
  });
  const snapshot = await operator.snapshot();
  expect(snapshot.schema).toBe('host-apps-snapshot/v3');
  expect(snapshot.rows[0]).toMatchObject({
    contract: 'static',
    state: 'running',
    releaseSha: sha,
    productRelease: {
      version: '2026.11.25.1',
      tag: 'v2026.11.25.1',
    },
  });

  /* Negative control: pointing the link at an unversioned prior release drops productRelease. */
  await rm(layout.currentLink);
  await symlink(`releases/${fixture.sha}`, layout.currentLink);
  const drifted = await operator.snapshot();
  expect(drifted.rows[0]?.productRelease).toBeUndefined();
});
