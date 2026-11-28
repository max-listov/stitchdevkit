import type { CapacityRetentionPlan } from '../../../release/capacity-retention-contract.ts';
import { planCapacity } from './capacity-plan.ts';
import {
  inventoryEvidence,
  inventoryOwnedCaches,
  inventoryTemporaryLink,
  refusedCandidateArtifacts,
} from './inventory-artifacts.ts';
import { inventoryReleaseRoots } from './inventory-releases.ts';
import {
  pinManifestReleases,
  pinProcessBoundReleases,
  pinUnresolvedAttempts,
  retainMinimumGenerations,
} from './pins.ts';
import type { CleanupRun } from './run.ts';
import { scanReleaseRoots } from './scan-releases.ts';

/**
 * The `inventory` operation: what is on disk, why each part is kept, and the plan over it.
 *
 * The order is the dependency order. Pins read the scan; the release-root inventory reads the
 * pins (a pinned release may reuse its published inventory); the plan reads every artifact.
 */
export async function inventoryAndPlan(run: CleanupRun): Promise<CapacityRetentionPlan> {
  await scanReleaseRoots(run);
  await pinManifestReleases(run);
  await retainMinimumGenerations(run);
  const activationSettled = await pinProcessBoundReleases(run);
  await pinUnresolvedAttempts(run, activationSettled);
  run.retentionArtifacts = await inventoryReleaseRoots(run);
  run.retentionArtifacts.push(
    ...(await inventoryOwnedCaches(run)),
    ...(await inventoryEvidence(run)),
    ...(await inventoryTemporaryLink(run)),
    ...refusedCandidateArtifacts(run),
  );
  return planCapacity(run);
}
