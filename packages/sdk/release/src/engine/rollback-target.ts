import path from 'node:path';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import {
  readSealedReleaseIdentity,
  rollbackIdentityRefusal,
} from '../release/sealed-identity.ts';
import {
  assertSupportedManifestTargetKinds,
  readProductionRuntimeManifestSource,
} from '../runtime/manifest.ts';
import { createReleaseLayout, getActiveReleaseSha, pathExists } from './layout.ts';
import { activationIsSettled, readReleaseMetadata } from './metadata.ts';
import type { ReleaseOptions } from './options-schema.ts';

/** Judge a retained target against the serving identity before reading its Git passport. */
export async function validateRollbackTarget(options: ReleaseOptions): Promise<void> {
  const layout = createReleaseLayout(options);
  if (!(await pathExists(layout.metadataPath))) {
    throw new Error(`Rollback target is not a prepared retained release: ${options.sha}`);
  }
  const metadata = await readReleaseMetadata(layout);
  if (metadata.sha !== options.sha) {
    throw new Error('Rollback target metadata SHA mismatch');
  }
  const currentSha = await getActiveReleaseSha(layout);
  if (currentSha === options.sha && activationIsSettled(metadata)) {
    throw new Error(`Rollback target is already active: ${options.sha}`);
  }
  const manifestSource = await readProductionRuntimeManifestSource(layout);
  if (manifestSource !== null) {
    let rawManifest: unknown;
    try {
      rawManifest = JSON.parse(manifestSource);
    } catch {
      rawManifest = null;
    }
    assertSupportedManifestTargetKinds(rawManifest);
  }
  // A retained runner declares its old identity; the serving seal is the authority.
  const refusal = rollbackIdentityRefusal({
    targetSha: options.sha,
    target: await readSealedReleaseIdentity(layout.releaseRoot),
    serving:
      (currentSha
        ? await readSealedReleaseIdentity(path.join(layout.releasesRoot, currentSha))
        : null) ?? resolveReleaseObservationIdentity(options.project),
  });
  if (refusal) throw new Error(refusal);
}
