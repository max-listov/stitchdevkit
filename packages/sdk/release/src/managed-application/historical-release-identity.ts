import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { ProductionRuntimeManifestSchema } from '../contract/runtime-manifest.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../engine/owned-release-paths.ts';

/**
 * Prove that an observed exact systemd release predates Managed Application Runtime.
 * This is the sole authorization for capturing a missing passport environment during first adoption.
 */
export async function assertPreManagedSystemdRelease(input: {
  project: ReleaseProject;
  releaseSha: string;
  releaseRoot: string;
  releasesRoot: string;
  unit: string;
}): Promise<void> {
  if (
    path.dirname(input.releaseRoot) !== input.releasesRoot ||
    path.basename(input.releaseRoot) !== input.releaseSha
  ) {
    throw new Error('Historical release identity escapes the immutable releases root');
  }
  const expectedIdentity = resolveReleaseObservationIdentity(input.project);
  if (!expectedIdentity) {
    throw new Error('Historical release identity requires release observation identity');
  }
  const manifestPath = path.join(input.releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH);
  const stat = await orNullWhenAbsent(() => lstat(manifestPath));
  if (!stat?.isFile() || stat.isSymbolicLink()) {
    throw new Error(
      'Historical release runtime manifest is missing or not a regular file',
    );
  }
  const manifest = ProductionRuntimeManifestSchema.parse(
    JSON.parse(await readFile(manifestPath, 'utf8')),
  );
  if (
    manifest.releaseSha !== input.releaseSha ||
    canonicalJson(manifest.identity) !== canonicalJson(expectedIdentity)
  ) {
    throw new Error('Historical release runtime manifest identity differs');
  }
  if (manifest.managedApplicationRuntime) {
    throw new Error('Managed historical release identity environment is missing');
  }
  if (
    !manifest.targets.some(
      (target) => target.kind === 'systemd' && target.unit === input.unit,
    )
  ) {
    throw new Error(
      'Historical release runtime manifest does not declare the systemd unit',
    );
  }
}
