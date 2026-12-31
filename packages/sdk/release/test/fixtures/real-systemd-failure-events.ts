import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { ActiveRuntimeManifestSetSchema } from '../../src/contract/active-runtime-manifest.ts';
import type { ProductionRuntimeManifest } from '../../src/contract/runtime-manifest.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../../src/engine/owned-release-paths.ts';
import { registerHostAppsDeployment } from '../../src/host-apps/catalog.ts';
import { createHostAppFailureEvents } from '../../src/host-apps/failure-events.ts';
import { createProductionRuntimeManifest } from '../../src/runtime/manifest-build.ts';
import {
  digestRuntimeManifestSource,
  writeActiveRuntimeManifestSetUnderLock,
} from '../../src/runtime/manifest-registry.ts';
import type { ProbeDeployment } from './real-systemd-release.ts';

const roots = temporaryRoots();
const CAPTURE = path.join(import.meta.dir, 'event-capture-at.ts');

/**
 * Publishes the release's runtime manifest the way activation does (its artifact and the active
 * set), which the probe's own activation, being only the supervisor's, leaves out.
 */
async function publishProbeManifest(
  deployment: ProbeDeployment,
  sha: string,
): Promise<ProductionRuntimeManifest> {
  const manifest = createProductionRuntimeManifest({
    project: deployment.project,
    repositoryId: 'probe',
    placements: [],
    releaseSha: sha,
    previousSha: null,
  });
  if (!manifest) throw new Error('the probe project declares no runtime manifest');
  const source = `${JSON.stringify(manifest, null, 2)}\n`;
  const artifact = path.join(
    deployment.runtimeRoot,
    'releases',
    sha,
    RUNTIME_MANIFEST_RELATIVE_PATH,
  );
  await mkdir(path.dirname(artifact), { recursive: true });
  await writeFile(artifact, source);
  await writeActiveRuntimeManifestSetUnderLock(
    deployment.runtimeRoot,
    ActiveRuntimeManifestSetSchema.parse({
      schema: 'active-runtime-manifest-set/v1',
      manifests: [
        {
          identity: manifest.identity,
          releaseSha: sha,
          manifestSha256: digestRuntimeManifestSource(source),
          activatedAt: new Date().toISOString(),
        },
      ],
    }),
  );
  return manifest;
}

/**
 * The node's failure-event capture for an activated probe release, owned by the run instead of the
 * node: the release's manifest published, the deployment registered in a catalog under `parent`,
 * and the capture executable systemd runs from the drop-in. The drop-in itself is left to the test
 * (`syncHostAppFailureEventBindings` with `captureExecutable: capture`), so it can look at the
 * units before it.
 */
export async function probeFailureCapture(input: {
  parent: string;
  deployment: ProbeDeployment;
  sha: string;
}) {
  const node = path.join(input.parent, 'node');
  await mkdir(node, { recursive: true });
  const catalogFile = path.join(node, 'catalog.json');
  const manifest = await publishProbeManifest(input.deployment, input.sha);
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot: input.deployment.runtimeRoot,
    manifest,
  });
  /* `/run` is mounted `noexec`: the capture systemd executes lives in the run's own scratch. */
  const capture = path.join(await roots('devkit-capture-'), 'event-capture');
  await writeFileExactMode(
    capture,
    `#!/bin/sh\nexec '${process.execPath}' '${CAPTURE}' '${catalogFile}' "$@"\n`,
    { mode: 0o755 },
  );
  const { projectId, deploymentId, environment } = manifest.identity;
  return {
    catalogFile,
    capture,
    manifest,
    events: createHostAppFailureEvents({ catalogFile }),
    selectorOf: (role: string) => `${projectId}/${deploymentId}/${environment}/${role}`,
  };
}
