import path from 'node:path';
import { canonicalDigest } from '../../../../../src/canonical-json.ts';
import {
  type RetentionArtifact,
  retentionInventoryMode,
} from '../../../release/capacity-retention-contract.ts';
import { createReleaseLayout } from '../../layout.ts';
import { readReleaseIdentity } from '../../metadata.ts';
import { readReleaseServingInventory } from '../../release-inventory-evidence.ts';
import {
  measureReleaseTree,
  type ReleaseTreeInventory,
} from '../../release-retention-inventory.ts';
import { type CleanupRun, measureInventoryClass, type ReleaseRoot } from './run.ts';

/** Why a release root is retained, in the vocabulary of the capacity plan. */
function releasePins(run: CleanupRun, sha: string): RetentionArtifact['pins'] {
  const pins: RetentionArtifact['pins'] = [];
  if (sha === run.activeSha) pins.push('active-release');
  if (run.manifestRollback.has(sha)) pins.push('rollback-generation');
  if (run.processBound.has(sha)) pins.push('process-binding');
  if (run.unresolvedReleaseShas.has(sha)) pins.push('unresolved-invocation');
  if (
    run.keep.has(sha) &&
    sha !== run.activeSha &&
    !run.manifestRollback.has(sha) &&
    !run.processBound.has(sha)
  )
    pins.push('minimum-generation');
  return pins.sort();
}

/**
 * The inventory a retained release published earlier, when it may stand in for a new walk.
 *
 * Only a pinned release can have one. An identity that cannot be read disqualifies the indexed
 * inventory, which is then measured afresh; so does an inventory of another release or one
 * without a digest.
 */
async function reusableInventory(
  run: CleanupRun,
  sha: string,
  pins: RetentionArtifact['pins'],
): Promise<ReleaseTreeInventory | null> {
  const indexed =
    pins.length > 0
      ? await readReleaseServingInventory(run.layout.runtimeRoot, sha)
      : null;
  if (indexed === null) return null;
  // tolerates: an identity that cannot be read; it disqualifies the indexed inventory, which is then measured afresh.
  const identity = await readReleaseIdentity(
    createReleaseLayout({ ...run.options, sha }),
  ).catch(() => null);
  const { inventory } = indexed;
  if (identity?.sha !== sha || inventory.artifactId !== sha || inventory.digest === null)
    return null;
  return {
    schema: 'release-tree-inventory/v1',
    status: inventory.status,
    bytes: inventory.bytes,
    digest: inventory.digest,
    logicalBytes: inventory.logicalBytes,
    exclusiveBytes: inventory.exclusiveBytes,
    sharedBytes: inventory.sharedBytes,
    entries: inventory.entries,
  };
}

/** One release root as a retention artifact, with its inventory recorded on the run. */
async function inventoryRelease(
  run: CleanupRun,
  release: ReleaseRoot,
): Promise<RetentionArtifact> {
  const releaseRoot = path.join(run.layout.releasesRoot, release.sha);
  const pins = releasePins(run, release.sha);
  const reused = await reusableInventory(run, release.sha, pins);
  const inventory =
    reused ??
    (await measureReleaseTree(releaseRoot, retentionInventoryMode(pins), {
      assertContinue: run.assertContinue,
    }));
  run.releaseInventories.set(release.sha, inventory);
  run.releaseInventoryEvidence.push({
    artifactId: release.sha,
    status: inventory.status,
    bytes: inventory.bytes,
    digest: inventory.digest,
    logicalBytes: inventory.logicalBytes,
    exclusiveBytes: inventory.exclusiveBytes,
    sharedBytes: inventory.sharedBytes,
    entries: inventory.entries,
    source: reused ? 'durable-index' : 'measured',
  });
  return {
    artifactId: release.sha,
    class: run.worktrees.has(path.resolve(releaseRoot)) ? 'worktree' : 'release',
    bytes: inventory.bytes,
    digest: canonicalDigest({
      release,
      inventoryDigest: inventory.digest,
      logicalBytes: inventory.logicalBytes,
      exclusiveBytes: inventory.exclusiveBytes,
      sharedBytes: inventory.sharedBytes,
      inventoryStatus: inventory.status,
    }),
    createdAt: release.preparedAt,
    owner: 'owned',
    lifecycle: run.keep.has(release.sha) ? 'retained' : 'eligible',
    pins,
  };
}

/**
 * The retention artifact of every release root, measured one root at a time or taken from the
 * durable index so background GC never holds multiple full-tree hardlink maps and concurrent
 * file-hash waves in memory at once on memory-constrained hosts.
 */
export function inventoryReleaseRoots(run: CleanupRun): Promise<RetentionArtifact[]> {
  return measureInventoryClass(
    run,
    'release-root',
    async () => {
      const artifacts: RetentionArtifact[] = [];
      for (const release of run.releases) {
        artifacts.push(await inventoryRelease(run, release));
      }
      return artifacts;
    },
    (artifacts) => ({
      artifacts: artifacts.length,
      bytes: artifacts.reduce((total, artifact) => total + artifact.bytes, 0),
      measuredArtifacts: run.releaseInventoryEvidence.filter(
        (inventory) => inventory.source === 'measured',
      ).length,
      reusedArtifacts: run.releaseInventoryEvidence.filter(
        (inventory) => inventory.source === 'durable-index',
      ).length,
    }),
  );
}
