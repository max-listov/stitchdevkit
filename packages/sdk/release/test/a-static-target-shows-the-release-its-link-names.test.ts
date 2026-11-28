import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import type { HostAppsDriver } from '../src/host-apps/driver-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';

const tempRoot = temporaryRoots();
const RELEASED = 'a'.repeat(40);
const BEFORE = 'b'.repeat(40);

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'landing',
  deploymentId: 'primary',
  environment: 'production',
};

const sealed = ProductionRuntimeManifestSchema.parse({
  schema: 'runtime-manifest/v1',
  identity,
  releaseSha: RELEASED,
  rollbackIdentity: null,
  policy: {
    mode: 'production',
    dev: false,
    watch: false,
    hmr: false,
    build: false,
    typecheck: false,
  },
  targets: [
    {
      id: 'site',
      kind: 'static',
      lifecycle: 'continuous',
      criticality: 'critical',
      probes: [],
      serving: { root: 'dist', cleanUrls: true, immutablePrefixes: ['/_assets/'] },
    },
  ],
  routes: [
    {
      id: 'web',
      targetId: 'site',
      domains: ['landing.invalid'],
      listeners: [{ port: 80, tls: false }],
      serving: { root: 'dist', cleanUrls: true, immutablePrefixes: ['/_assets/'] },
    },
  ],
});

/* Nothing runs, so a driver that is asked anything has been asked about the wrong kind of target. */
const neverAsked: HostAppsDriver = {
  async observe(unit) {
    throw new Error(`a static target must never be asked of systemd: ${unit}`);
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

async function host() {
  const root = await tempRoot('devkit-static-target-');
  const runtimeRoot = path.join(root, 'srv/landing');
  const catalogFile = path.join(root, 'apps/catalog.json');
  const releaseRoot = path.join(runtimeRoot, 'releases', RELEASED);
  const artifact = path.join(releaseRoot, '.release/runtime-manifest.json');
  await mkdir(path.dirname(artifact), { recursive: true });
  await writeFile(artifact, JSON.stringify(sealed));
  await writeFile(
    path.join(releaseRoot, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/landing' },
      presentation: { version: 1, icon: 'lucide:rocket' },
    }),
  );
  await mkdir(path.join(runtimeRoot, 'state/runtime/manifests'), { recursive: true });
  await writeFile(
    path.join(runtimeRoot, 'state/runtime/manifests/active.json'),
    JSON.stringify({
      schema: 'active-runtime-manifest-set/v1',
      manifests: [
        {
          identity,
          releaseSha: RELEASED,
          manifestSha256: createHash('sha256')
            .update(canonicalJson(sealed))
            .digest('hex'),
          activatedAt: '2026-11-12T05:00:00.000Z',
        },
      ],
      transitions: [],
    }),
  );
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot,
    manifest: sealed,
    registeredAt: '2026-11-12T05:00:00.000Z',
  });
  const operator = createHostAppsOperator({
    catalogFile,
    driver: neverAsked,
    readUptimeSeconds: async () => 1,
  });
  const link = path.join(runtimeRoot, 'current');
  const row = async () => (await operator.snapshot()).rows[0];
  return { link, row, operator };
}

test('the row of a static target says which release the link names: the registered one, another, or none', async () => {
  const { link, row, operator } = await host();

  /* No link: the deployment is registered and serves nothing. */
  expect(await row()).toMatchObject({
    contract: 'static',
    state: 'missing',
    incident: 'release-link-absent',
    releaseSha: RELEASED,
    pid: null,
    unit: null,
  });

  await symlink(`releases/${RELEASED}`, link);
  expect(await row()).toMatchObject({
    contract: 'static',
    process: 'site',
    state: 'running',
    incident: null,
    releaseSha: RELEASED,
    activeReleaseSha: RELEASED,
    presentation: { icon: 'lucide:rocket', asset: null },
  });

  /* A link left on the release before: what is served is read, not taken from the registration. */
  await rm(link);
  await mkdir(path.join(path.dirname(link), 'releases', BEFORE));
  await symlink(`releases/${BEFORE}`, link);
  const drift = await row();
  expect(drift).toMatchObject({
    state: 'degraded',
    incident: 'release-link-names-another-release',
    releaseSha: BEFORE,
    activeReleaseSha: RELEASED,
  });
  expect(drift?.presentation).toBeUndefined();

  /* A matching SHA as the basename of a foreign directory does not prove a release. */
  await rm(link);
  const foreign = path.join(path.dirname(link), 'foreign', RELEASED);
  await mkdir(foreign, { recursive: true });
  await symlink(foreign, link);
  expect(await row()).toMatchObject({
    state: 'observer-unknown',
    incident: 'release-link-unreadable',
  });

  /* A link to a release that is not there serves nothing. */
  await rm(link);
  await symlink(`releases/${'c'.repeat(40)}`, link);
  expect(await row()).toMatchObject({
    state: 'missing',
    incident: 'release-link-absent',
  });

  /* A link that names something that is not a release is not known, and is not guessed. */
  await rm(link);
  await symlink('somewhere-else', link);
  expect(await row()).toMatchObject({
    state: 'observer-unknown',
    incident: 'release-link-unreadable',
    releaseSha: RELEASED,
  });

  /* There is no process to restart. */
  expect((await operator.restart('landing')).status).toBe('unsupported-contract');
});
