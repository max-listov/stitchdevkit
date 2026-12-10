import { createHash } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
} from '../../src/contract/runtime-manifest.ts';
import { importDeploymentReservation } from '../../src/deployment/reservations.ts';
import { assignDeploymentRoot } from '../../src/deployment/roots.ts';
import { registerHostAppsDeployment } from '../../src/host-apps/catalog.ts';
import type { HostAppsIdentityCutoverRequest } from '../../src/host-apps/identity-cutover-contract.ts';
import { writeActiveRuntimeManifestSetUnderLock } from '../../src/runtime/manifest-registry.ts';

/** Every fixture this module hands out is removed after the test that asked for it. */
const tempRoot = temporaryRoots();

export function systemdManifest(input: {
  projectId: string;
  repositoryId: string;
  releaseSha: string;
  unitPrefix: string;
}): ProductionRuntimeManifest {
  return ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: input.projectId,
      deploymentId: 'primary',
      environment: 'production',
    },
    repositoryId: input.repositoryId,
    releaseSha: input.releaseSha,
    rollbackIdentity: null,
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
    targets: ['backend', 'frontend'].map((id) => ({
      id,
      kind: 'systemd',
      unit: `${input.unitPrefix}-${id}.service`,
      lifecycle: 'continuous',
      criticality: 'critical',
      probes: ['health'],
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      operator: {
        app: input.projectId,
        process: id,
        log: { kind: 'file', relativePath: `logs/${id}-combined.log` },
        boot: {
          unitFragmentSha256: 'a'.repeat(64),
          executable: 'dist/server.js',
          cwd: '.',
          environmentFile: '.env',
          probe: { kind: 'http', url: 'http://127.0.0.1:3220/health', timeoutMs: 5_000 },
        },
      },
    })),
    routes: [
      {
        id: 'api',
        targetId: 'backend',
        pathPrefix: '/',
        exposure: null,
        tls: { owner: 'none' },
        domains: ['api.example.invalid'],
        listeners: [{ port: 80, tls: false }],
        upstream: ['http:', '', '127.0.0.1:3220'].join('/'),
      },
    ],
  });
}

export async function createIdentityCutoverFixture() {
  const root = await tempRoot('devkit-identity-cutover-');
  const stateRoot = path.join(root, 'owner');
  const catalogFile = path.join(stateRoot, 'catalog.json');
  const sourceRoot = path.join(root, 'legacy-product');
  const targetRoot = path.join(root, 'current-product');
  const source = systemdManifest({
    projectId: 'legacy-product',
    repositoryId: 'example/legacy-product',
    releaseSha: 'a'.repeat(40),
    unitPrefix: 'legacy',
  });
  const target = systemdManifest({
    projectId: 'current-product',
    repositoryId: 'example/current-product',
    releaseSha: 'b'.repeat(40),
    unitPrefix: 'current',
  });
  await mkdir(stateRoot, { recursive: true });
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot: sourceRoot,
    manifest: source,
    registeredAt: '2026-09-20T12:00:00.000Z',
  });
  await assignDeploymentRoot({
    stateRoot,
    identity: source.identity,
    declaredRoot: sourceRoot,
    now: () => new Date('2026-09-20T12:00:00.000Z'),
  });
  await importDeploymentReservation({
    stateRoot,
    identity: source.identity,
    variable: 'BACKEND_PORT',
    port: 3220,
    now: () => new Date('2026-09-20T12:00:00.000Z'),
  });
  await importDeploymentReservation({
    stateRoot,
    identity: source.identity,
    variable: 'PORT',
    port: 3221,
    now: () => new Date('2026-09-20T12:00:00.000Z'),
  });
  for (const manifest of [source, target]) {
    const manifestFile = path.join(
      targetRoot,
      'releases',
      manifest.releaseSha,
      '.release/runtime-manifest.json',
    );
    await mkdir(path.dirname(manifestFile), { recursive: true });
    await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  await symlink(
    path.join('releases', target.releaseSha),
    path.join(targetRoot, 'current'),
  );
  await writeActiveRuntimeManifestSetUnderLock(targetRoot, {
    schema: 'active-runtime-manifest-set/v1',
    manifests: [
      {
        identity: source.identity,
        releaseSha: source.releaseSha,
        manifestSha256: createHash('sha256').update(canonicalJson(source)).digest('hex'),
        activatedAt: '2026-09-20T12:00:00.000Z',
        activationSet: null,
        rollbackReleaseSha: null,
      },
    ],
    transitions: [],
  });
  const request: HostAppsIdentityCutoverRequest = {
    schema: 'host-apps-identity-cutover-request/v1',
    sourceIdentity: source.identity,
    targetRuntimeRoot: targetRoot,
    targetReleaseSha: target.releaseSha,
    expectedCatalogRevision: 1,
  };
  return {
    root,
    stateRoot,
    catalogFile,
    sourceRoot,
    targetRoot,
    source,
    target,
    request,
  };
}
