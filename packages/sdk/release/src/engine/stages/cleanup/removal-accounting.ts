import path from 'node:path';
import type { CapacityRetentionPlan } from '../../../release/capacity-retention-contract.ts';
import { pathExists } from '../../layout.ts';
import { neverServed } from './pins.ts';
import type { CleanupRun } from './run.ts';

/** Interrupted candidates the plan deleted and the filesystem no longer has. */
export async function countInterruptedCandidatesRemoved(
  run: CleanupRun,
  plan: CapacityRetentionPlan,
): Promise<number> {
  let removed = 0;
  for (const release of run.releases) {
    if (
      release.interrupted &&
      plan.items.some(
        (item) => item.artifactId === release.sha && item.action === 'delete',
      ) &&
      !(await pathExists(path.join(run.layout.releasesRoot, release.sha)))
    )
      removed += 1;
  }
  return removed;
}

/** Whether the plan deleted the `current.next-<sha>` link, the only evidence artifact that may be a symlink. */
export function temporaryLinkWasRemoved(
  run: CleanupRun,
  plan: CapacityRetentionPlan,
): boolean {
  return plan.items.some(
    (item) =>
      item.class === 'evidence' &&
      item.action === 'delete' &&
      run.retentionTargets.get(item.artifactId)?.allowSymlink === true,
  );
}

export interface PrepareCachePrune {
  retainedEntries: number;
  removedEntries: number;
  removedStaging: number;
}

/** The prepare-cache entries the plan kept and the executor removed; staging is part of the entries. */
export function summarizePrepareCachePrune(
  run: CleanupRun,
  plan: CapacityRetentionPlan,
): PrepareCachePrune {
  return {
    retainedEntries: plan.items.filter(
      (item) => item.class === 'prepare-cache' && item.action === 'retain',
    ).length,
    removedEntries: run.removedByClass.get('prepare-cache') ?? 0,
    removedStaging: 0,
  };
}

/**
 * The releases this pass removed that the retention window could have counted: ones that can serve
 * again. A release nothing served, one no rollback reaches or an interrupted candidate leaves for
 * its own reason whatever the window holds.
 */
export function windowReleasesRemoved(
  run: CleanupRun,
  plan: CapacityRetentionPlan,
): { sha: string; createdAt: string }[] {
  const removed = new Set(
    run.candidates
      .filter((candidate) => candidate.outcome === 'removed')
      .map((candidate) => candidate.sha),
  );
  const interrupted = new Set(
    run.releases.filter((release) => release.interrupted).map((release) => release.sha),
  );
  return plan.items
    .filter(
      (item) =>
        (item.class === 'release' || item.class === 'worktree') &&
        item.action === 'delete' &&
        removed.has(item.artifactId) &&
        !interrupted.has(item.artifactId) &&
        !run.unreachable.has(item.artifactId) &&
        !neverServed(run.retentionMetadata.get(item.artifactId)),
    )
    .map((item) => ({ sha: item.artifactId, createdAt: item.createdAt }));
}
