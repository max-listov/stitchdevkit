import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassportSchema, readPassport } from 'stitchdevkit/quality/passport';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { assertPlacementComplete } from '../src/contract/placement-applicability.ts';
import { assertReleasePlacementComplete } from '../src/contract/project.ts';
import {
  normalizeDeclaredRuntimeManifest,
  ProductionRuntimeManifestDeclarationSchema,
  ProductionRuntimeManifestSchema,
} from '../src/contract/runtime-manifest.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { readNodePortMap } from '../src/node/port-map.ts';
import { readNodeRoutes } from '../src/node/route/routes-read.ts';
import { readReleasePassportFacts } from '../src/release/passport-read.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const policy = {
  mode: 'production',
  dev: false,
  watch: false,
  hmr: false,
  build: false,
  typecheck: false,
};
const target = {
  id: 'bot',
  kind: 'systemd',
  unit: 'bot.service',
  lifecycle: 'continuous',
  criticality: 'critical',
  probes: [],
  resourceBudget: { memoryMb: 256, cpuPercent: 50 },
  operator: {
    app: 'bot',
    process: 'bot',
    log: { kind: 'journal' },
    boot: {
      unitFragmentSha256: 'f'.repeat(64),
      executable: 'dist/index.js',
      cwd: '.',
      environmentFile: 'runtime/systemd/bot.environment',
      probe: { kind: 'application-state', timeoutMs: 5_000 },
    },
  },
};

test('each half is declared or declared absent; neither and both are refused by name', () => {
  expect(() =>
    assertPlacementComplete({
      declared: { ports: false, routes: false },
      notApplicable: {},
    }),
  ).toThrow(
    'application-passport-incomplete: no ports are declared and the passport does not say they do not apply',
  );
  expect(() =>
    assertPlacementComplete({
      declared: { ports: true, routes: false },
      notApplicable: { ports: 'bot on long polling', routes: 'no inbound traffic' },
    }),
  ).toThrow(/ports are declared in .* says they do not apply \("bot on long polling"\)/);
  assertPlacementComplete({
    declared: { ports: false, routes: false },
    notApplicable: { ports: 'bot on long polling', routes: 'no inbound traffic' },
  });
  assertPlacementComplete({ declared: { ports: true, routes: true }, notApplicable: {} });
});

test('a release project is judged on its port names, its sites and its route roles', async () => {
  const fixture = await createReleaseFixture();
  /* No runtime manifest, no deployment row, nothing to judge. */
  assertReleasePlacementComplete({
    project: fixture.project,
    placements: [],
    notApplicable: {},
  });
  const project = {
    ...fixture.project,
    deployment: { deploymentId: 'primary', environment: 'production' },
    runtimeManifest: normalizeDeclaredRuntimeManifest(
      ProductionRuntimeManifestDeclarationSchema.parse({
        policy,
        targets: [target],
      }),
      fixture.project.id,
    ),
  };
  expect(() =>
    assertReleasePlacementComplete({ project, placements: [], notApplicable: {} }),
  ).toThrow(/no ports .*; no routes /);
  /* A site of another environment places nothing in this one. */
  expect(() =>
    assertReleasePlacementComplete({
      project,
      placements: [{ environment: 'development' }],
      notApplicable: { ports: 'the site is files the node serves' },
    }),
  ).toThrow(/no routes are declared/);
  /* A placed site is a route; a port is a name the release reads, and this one reads none. */
  assertReleasePlacementComplete({
    project,
    placements: [{ environment: 'production' }],
    notApplicable: { ports: 'the site is files the node serves' },
  });
  expect(() =>
    assertReleasePlacementComplete({
      project,
      placements: [{ environment: 'production' }],
      notApplicable: { ports: 'the site is files the node serves', routes: 'none' },
    }),
  ).toThrow(/routes are declared in .* says they do not apply/);
  expect(() =>
    assertReleasePlacementComplete({
      project,
      placements: [{ environment: 'production' }],
      notApplicable: {},
    }),
  ).toThrow(/no ports are declared/);
  /* Files listen on nothing, whatever the passport says or leaves out. */
  const files = {
    ...project,
    runtimeManifest: normalizeDeclaredRuntimeManifest(
      ProductionRuntimeManifestDeclarationSchema.parse({
        policy,
        targets: [
          {
            id: 'web',
            kind: 'static',
            lifecycle: 'continuous',
            criticality: 'critical',
            serving: { root: 'dist', cleanUrls: true, immutablePrefixes: [] },
          },
        ],
      }),
      fixture.project.id,
    ),
  };
  for (const notApplicable of [{}, { ports: 'the site is files' }])
    assertReleasePlacementComplete({
      project: files,
      placements: [{ environment: 'production' }],
      notApplicable,
    });
  expect(() =>
    assertReleasePlacementComplete({ project: files, placements: [], notApplicable: {} }),
  ).toThrow(/^application-passport-incomplete: no routes are declared/);
});

test('the release reads the reasons its passport owner reads', async () => {
  const root = await tempRoot('devkit-placement-passport-');
  const declaration = PassportSchema.parse({
    schemaVersion: 1,
    identity: { repositoryId: 'owner/bot', policy: 'own-private' },
    layout: { surfaces: [{ path: 'src', classification: 'deliverable' }] },
    rules: { deferred: {} },
    domain: {
      placement: {
        ports: { notApplicable: 'bot on long polling: it listens on no port' },
        routes: { notApplicable: 'no inbound connection: the product has no domain' },
      },
    },
  });
  await writeFile(path.join(root, '.passport.json'), JSON.stringify(declaration));
  const owner = (await readPassport(root))?.domain?.placement;
  expect(readReleasePassportFacts(root).notApplicable).toEqual({
    ports: owner?.ports?.notApplicable,
    routes: owner?.routes?.notApplicable,
  });
  expect(readReleasePassportFacts(root).notApplicable.ports).toBe(
    'bot on long polling: it listens on no port',
  );
});

test('the passport owner refuses a placement that denies the route or the port of a placed site', () => {
  const parsed = PassportSchema.safeParse({
    schemaVersion: 1,
    identity: { repositoryId: 'owner/bot', policy: 'own-private' },
    layout: { surfaces: [{ path: 'src', classification: 'deliverable' }] },
    rules: { deferred: {} },
    domain: {
      sites: [
        {
          domain: 'hook.example.app',
          environment: 'production',
          target: 'bot',
        },
      ],
      placement: { routes: { notApplicable: 'bot on long polling' } },
    },
  });
  expect(parsed.success).toBe(false);
  expect(JSON.stringify(parsed.error?.issues)).toContain(
    'says the product has no routes, but hook.example.app is placed on bot',
  );
  /* A site served on a port, with the ports half declared absent: two facts that cannot both hold. */
  const served = (placement: Record<string, unknown> | undefined) =>
    PassportSchema.safeParse({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/bot', policy: 'own-private' },
      layout: { surfaces: [{ path: 'src', classification: 'deliverable' }] },
      rules: { deferred: {} },
      domain: {
        sites: [
          {
            domain: 'hook.example.app',
            environment: 'production',
            target: 'bot',
            port: 3040,
          },
        ],
        ...(placement ? { placement } : {}),
      },
    });
  const denied = served({ ports: { notApplicable: 'bot on long polling' } });
  expect(denied.success).toBe(false);
  expect(JSON.stringify(denied.error?.issues)).toContain(
    'says the product listens on no port, but hook.example.app is served on port 3040',
  );
  /* The same site with nothing denied is lawful: the port is where the role runs today. */
  expect(served(undefined).success).toBe(true);
});

test('the node reads say which deployment has no ports or routes, and why', async () => {
  const stateRoot = await tempRoot('devkit-placement-node-');
  const identity: ReleaseObservationIdentity = {
    schemaVersion: 1,
    projectId: 'bot',
    deploymentId: 'primary',
    environment: 'production',
  };
  await registerHostAppsDeployment({
    catalogFile: path.join(stateRoot, 'catalog.json'),
    runtimeRoot: '/srv/bot',
    manifest: ProductionRuntimeManifestSchema.parse({
      schema: 'runtime-manifest/v1',
      identity,
      releaseSha: 'c'.repeat(40),
      rollbackIdentity: null,
      policy,
      targets: [target],
      notApplicable: { ports: 'bot on long polling', routes: 'no inbound traffic' },
    }),
    registeredAt: '2026-10-07T05:00:00.000Z',
  });
  const routes = await readNodeRoutes({
    profile: HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-alpha',
      environment: 'production',
      stateRoot,
    }),
  });
  expect(routes.notApplicable).toEqual([{ identity, reason: 'no inbound traffic' }]);
  const ports = await readNodePortMap({ stateRoot });
  expect(ports.notApplicable).toEqual([{ identity, reason: 'bot on long polling' }]);
});
