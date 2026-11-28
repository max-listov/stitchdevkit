import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../../../src/index.ts';
import type { ReleaseObservationIdentity } from '../../src/contract/observation.ts';
import {
  ProductionRuntimeManifestSchema,
  type ProductionRuntimeTarget,
} from '../../src/contract/runtime-manifest.ts';

export const PM2_SCOPE_FIXTURE_SHA = 'd'.repeat(40);
export async function writePm2ScopeFixtureManifest(input: {
  runtimeRoot: string;
  identity: ReleaseObservationIdentity;
  targets: ProductionRuntimeTarget[];
}) {
  const releaseRoot = path.join(input.runtimeRoot, 'releases', PM2_SCOPE_FIXTURE_SHA);
  const manifest = ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: input.identity,
    releaseSha: PM2_SCOPE_FIXTURE_SHA,
    rollbackIdentity: null,
    targets: input.targets,
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
  });
  await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
  await mkdir(path.join(input.runtimeRoot, 'state/runtime/manifests'), {
    recursive: true,
  });
  await writeFile(
    path.join(releaseRoot, '.release/runtime-manifest.json'),
    JSON.stringify(manifest),
  );
  await writeFile(
    path.join(input.runtimeRoot, 'state/runtime/manifests/active.json'),
    JSON.stringify({
      schema: 'active-runtime-manifest-set/v1',
      transitions: [],
      manifests: [
        {
          identity: input.identity,
          releaseSha: PM2_SCOPE_FIXTURE_SHA,
          manifestSha256: createHash('sha256')
            .update(canonicalJson(manifest))
            .digest('hex'),
          activatedAt: new Date().toISOString(),
        },
      ],
    }),
  );
  const bindings: Record<
    string,
    { sha: string; releaseRoot: string; outputs: Record<string, string> }
  > = {};
  for (const target of manifest.targets)
    if (target.kind === 'pm2')
      bindings[target.processName] = {
        sha: PM2_SCOPE_FIXTURE_SHA,
        releaseRoot,
        outputs: {},
      };
  await writeFile(
    path.join(releaseRoot, '.release.json'),
    JSON.stringify({ processActivation: { bindings } }),
  );
  return { manifest, releaseRoot };
}
