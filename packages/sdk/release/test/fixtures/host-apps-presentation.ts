import { createHash } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../../src/contract/observation.ts';
import type { RuntimeRoute } from '../../src/contract/routing.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
  type ProductionRuntimeTarget,
} from '../../src/contract/runtime-manifest.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../../src/engine/owned-release-paths.ts';
import { registerHostAppsDeployment } from '../../src/host-apps/catalog.ts';
import {
  digestRuntimeManifestSource,
  writeActiveRuntimeManifestSetUnderLock,
} from '../../src/runtime/manifest-registry.ts';

const roots = temporaryRoots();

/* A real PNG signature followed by bytes the reader does not interpret. */
export const PNG = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4, 5, 6, 7, 8,
]);
export const sha256 = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

export const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'face-fixture',
  deploymentId: 'primary',
  environment: 'production',
};

export async function writeSystemdScopeFixtureManifest(input: {
  runtimeRoot: string;
  identity: ReleaseObservationIdentity;
  targets: ProductionRuntimeTarget[];
  routes?: RuntimeRoute[];
  releaseSha?: string;
}): Promise<{ manifest: ProductionRuntimeManifest; releaseRoot: string }> {
  const releaseSha = input.releaseSha ?? 'd'.repeat(40);
  const releaseRoot = path.join(input.runtimeRoot, 'releases', releaseSha);
  const manifest = ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: input.identity,
    repositoryId: `example/${input.identity.projectId}`,
    releaseSha,
    rollbackIdentity: null,
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
    targets: input.targets,
    routes: input.routes ?? [],
  });
  const source = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestFile = path.join(releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH);
  await mkdir(path.dirname(manifestFile), { recursive: true });
  await writeFile(manifestFile, source);
  await writeActiveRuntimeManifestSetUnderLock(input.runtimeRoot, {
    schema: 'active-runtime-manifest-set/v1',
    manifests: [
      {
        identity: input.identity,
        releaseSha,
        manifestSha256: digestRuntimeManifestSource(source),
        activatedAt: '2026-10-01T00:00:00.000Z',
        activationSet: null,
        rollbackReleaseSha: null,
      },
    ],
    transitions: [],
  });
  return { manifest, releaseRoot };
}

/** A node whose catalog holds one deployment with an active release, and that release's passport. */
export async function createPresentationNodeFixture(
  presentation?: Record<string, unknown>,
  options: {
    linkedRuntimeRoot?: boolean;
    targetCount?: number;
    routes?: RuntimeRoute[];
  } = {},
) {
  const root = await roots('host-apps-face-');
  const runtimeRoot = path.join(root, 'runtime');
  const declared = await writeSystemdScopeFixtureManifest({
    runtimeRoot,
    identity,
    targets: Array.from(
      { length: options.targetCount ?? 1 },
      (_, index): ProductionRuntimeTarget => {
        const id = index === 0 ? 'api' : `worker-${String(index).padStart(5, '0')}`;
        return {
          kind: 'systemd',
          id,
          unit: `face-${id}.service`,
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 16, cpuPercent: 25 },
          operator: {
            app: 'face-fixture',
            process: id,
            log: { kind: 'journal' },
            boot: {
              unitFragmentSha256: 'a'.repeat(64),
              executable: 'dist/server.js',
              cwd: '.',
              environmentFile: '.env',
              probe: {
                kind: 'http',
                url: 'http://127.0.0.1:4000/health',
                timeoutMs: 5_000,
              },
            },
          },
        };
      },
    ),
    ...(options.routes ? { routes: options.routes } : {}),
  });
  const catalogFile = path.join(root, 'node', 'catalog.json');
  const declaredRoot = options.linkedRuntimeRoot
    ? path.join(root, 'configured')
    : runtimeRoot;
  if (options.linkedRuntimeRoot) await symlink(runtimeRoot, declaredRoot);
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot: declaredRoot,
    manifest: declared.manifest,
  });
  await writeFile(
    path.join(declared.releaseRoot, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/face' },
      ...(presentation === undefined ? {} : { presentation }),
    }),
  );
  return { root, catalogFile, releaseRoot: declared.releaseRoot };
}

export async function writeNodeProfile(
  root: string,
  catalogFile: string,
): Promise<string> {
  const profileFile = path.join(root, 'profile.json');
  await writeFile(
    profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'fixture',
      environment: 'production',
      stateRoot: path.dirname(catalogFile),
    }),
  );
  return profileFile;
}
