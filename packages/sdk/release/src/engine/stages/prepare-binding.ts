import { readReleasePassportFacts } from '../../release/passport-read.ts';
import { materializeProductionRuntimeManifest } from '../../runtime/manifest-build.ts';
import { giveApplicationItsState } from '../application-state-owner.ts';
import { bindReleaseStateDirectories, type createReleaseLayout } from '../layout.ts';
import { readReleaseMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { retainedProductRelease } from '../product-release.ts';

/**
 * Bind a prepared release to its state and derive its runtime evidence.
 *
 * The predecessor is the one its metadata recorded at preparation, never the
 * release serving now. The two agree for a fresh candidate; they part when the
 * candidate being re-bound is itself serving — a run activated it and failed
 * its verification — and reading `current` then named the release as its own
 * rollback target, in a manifest no verification could match again.
 */
export async function bindPreparedRelease(
  options: ReleaseOptions,
  layout: ReturnType<typeof createReleaseLayout>,
): Promise<void> {
  await bindReleaseStateDirectories(layout);
  await giveApplicationItsState({ project: options.project, layout });
  await materializeProductionRuntimeManifest({
    ...(options.project.productRelease
      ? { productRelease: await retainedProductRelease(options) }
      : {}),
    layout,
    project: options.project,
    ...readReleasePassportFacts(layout.releaseRoot),
    issuedPorts: options.nodeIssuedPorts,
    standbyPorts: options.nodeIssuedStandbyPorts,
    previousSha: (await readReleaseMetadata(layout)).previousSha,
  });
}
