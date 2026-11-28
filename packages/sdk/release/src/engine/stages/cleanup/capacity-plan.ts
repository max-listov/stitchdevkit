import { measureReleaseCapacity } from '../../../release/capacity.ts';
import { planCapacityRetention } from '../../../release/capacity-retention.ts';
import type {
  CapacityRetentionPlan,
  CapacityRetentionPolicy,
} from '../../../release/capacity-retention-contract.ts';
import { type CleanupRun, measureInventoryClass } from './run.ts';

/** The policy of a project that declares none: every budget is unlimited, so only the declared generations bind. */
function defaultRetentionPolicy(): CapacityRetentionPolicy {
  const unlimited = {
    highBytes: Number.MAX_SAFE_INTEGER,
    lowBytes: Number.MAX_SAFE_INTEGER,
  };
  return {
    schemaVersion: 1,
    rollbackGenerations: 1,
    evidenceTtlDays: 30,
    minimumFreeBytes: 0,
    highUsedPercent: 99,
    lowUsedPercent: 98,
    classBudgets: {
      release: unlimited,
      worktree: unlimited,
      'origin-object': unlimited,
      'prepare-cache': unlimited,
      'build-cache': unlimited,
      'gate-cache': unlimited,
      evidence: unlimited,
    },
  };
}

/** The capacity plan over everything inventoried, measured against the filesystem of the runtime root. */
export function planCapacity(run: CleanupRun): Promise<CapacityRetentionPlan> {
  const { layout, options, retentionArtifacts } = run;
  return measureInventoryClass(
    run,
    'capacity',
    async () => {
      const { totalBytes, freeBytes } = await measureReleaseCapacity(layout.runtimeRoot);
      return planCapacityRetention({
        policy: options.project.retention ?? defaultRetentionPolicy(),
        capacity: { totalBytes, freeBytes },
        artifacts: retentionArtifacts,
      });
    },
    () => ({
      artifacts: retentionArtifacts.length,
      bytes: retentionArtifacts.reduce((total, artifact) => total + artifact.bytes, 0),
      measuredArtifacts: 0,
      reusedArtifacts: 0,
    }),
  );
}

/** Why a release the plan keeps is kept, in the words of the report. */
function retainedRelease(
  run: CleanupRun,
  sha: string,
  capacityPlan: CapacityRetentionPlan,
): Pick<CleanupRun['candidates'][number], 'classification' | 'reason'> {
  if (sha === run.activeSha)
    return { classification: 'active', reason: 'active production root' };
  if (run.manifestActive.has(sha))
    return {
      classification: 'manifest-active',
      reason: 'pinned by active runtime manifest registry',
    };
  if (run.manifestRollback.has(sha))
    return {
      classification: 'manifest-rollback',
      reason: 'pinned by explicit runtime manifest rollback identity',
    };
  if (run.processBound.has(sha))
    return {
      classification: 'process-bound',
      reason: 'referenced by process activation evidence',
    };
  return {
    classification: 'retained',
    reason:
      capacityPlan.status === 'ambiguous-owner'
        ? 'capacity plan refused: ownership of some artifact is ambiguous'
        : 'inside configured retention window',
  };
}

/** Records every release the plan does not delete as a retained candidate. */
export function recordRetainedReleases(
  run: CleanupRun,
  capacityPlan: CapacityRetentionPlan,
): void {
  for (const release of run.releases) {
    const planned = capacityPlan.items.find((item) => item.artifactId === release.sha);
    if (planned?.action === 'delete') continue;
    run.candidates.push({
      sha: release.sha,
      strategy: 'keep',
      outcome: 'retained',
      ...retainedRelease(run, release.sha, capacityPlan),
    });
  }
}
