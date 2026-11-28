import { createHash } from 'node:crypto';
import { symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../../src/contract/observation.ts';
import { registerHostAppsDeployment } from '../../src/host-apps/catalog.ts';
import { writePm2ScopeFixtureManifest } from './pm2-scope-catalog.ts';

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

/** A node whose catalog holds one deployment with an active release, and that release's passport. */
export async function createPresentationNodeFixture(
  presentation?: Record<string, unknown>,
  options: { linkedRuntimeRoot?: boolean; targetCount?: number } = {},
) {
  const root = await roots('host-apps-face-');
  const runtimeRoot = path.join(root, 'runtime');
  const declared = await writePm2ScopeFixtureManifest({
    runtimeRoot,
    identity,
    targets: Array.from({ length: options.targetCount ?? 1 }, (_, index) => {
      const id = index === 0 ? 'api' : `worker-${String(index).padStart(5, '0')}`;
      return {
        kind: 'pm2',
        id,
        processName: `face-${id}`,
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 16, cpuPercent: 25 },
      };
    }),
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
