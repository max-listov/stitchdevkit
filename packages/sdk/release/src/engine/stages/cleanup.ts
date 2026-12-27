import { releaseRuntimeRoot } from '../../contract/project-schema.ts';
import { executeCapacityRetention } from '../../release/capacity-retention.ts';
import type {
  CapacityRetentionPlan,
  CapacityRetentionResult,
} from '../../release/capacity-retention-contract.ts';
import { withRuntimeManifestRegistryLock } from '../../runtime/manifest-registry.ts';
import { collectUnusedNodeRuntimes } from '../../runtime/node-runtime-inventory.ts';
import type { CleanupReport, CleanupRetentionVerdict } from '../cleanup-schema.ts';
import { operatorLine } from '../command-output.ts';
import { createReleaseLayout } from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import type { readReleaseServingInventory } from '../release-inventory-evidence.ts';
import { recordRetainedReleases } from './cleanup/capacity-plan.ts';
import { sweepExpiredDeployments } from './cleanup/deployments.ts';
import {
  allowedGenerations,
  declaredGenerations,
  readNodeGenerationCeiling,
  releasesTakenByNodeCeiling,
} from './cleanup/generations.ts';
import { inventoryAndPlan } from './cleanup/inventory.ts';
import {
  convergeHostAppsCatalog,
  publishRetainedInventories,
  retainedReleaseShas,
} from './cleanup/publish-inventories.ts';
import { drainQuarantine, readLeftoverQuarantine } from './cleanup/quarantine.ts';
import {
  countInterruptedCandidatesRemoved,
  summarizePrepareCachePrune,
  temporaryLinkWasRemoved,
  windowReleasesRemoved,
} from './cleanup/removal-accounting.ts';
import { removeRetentionArtifact } from './cleanup/remove-release.ts';
import {
  announceCleanup,
  buildCleanupReport,
  unjudgedArtifacts,
} from './cleanup/report.ts';
import { currentRetentionArtifacts } from './cleanup/revalidate.ts';
import { type DeferredDelete, measure, openCleanupRun } from './cleanup/run.ts';
import { pruneRuntimeStateStage } from './cleanup/runtime-state.ts';

export interface CleanupRetentionPersistence {
  resumePlan?: CapacityRetentionPlan;
  previousPlan?: CapacityRetentionPlan;
  readPublishedInventory?: typeof readReleaseServingInventory;
  planned(plan: CapacityRetentionPlan): Promise<void>;
  transition(input: {
    artifactId: string;
    status: 'removing' | 'removed' | 'absent' | 'failed';
    removedBytes: number;
  }): Promise<void>;
}

/**
 * The shortfall, said out loud with its holders named, or nothing when there is none.
 *
 * A plan that frees part of what it needed is a success and a warning at once,
 * and the warning half is the one that used to be silent: it reached the
 * operator as `removed 0` inside a JSON document, which reads as an idle disk.
 * The condition this exists for is a node running out of space, and the person
 * reading that console is the one who can still act on it.
 */
export function describeRetentionShortfall(
  result: CapacityRetentionResult | null,
): string | null {
  if (!result || result.deficitBytes === 0) return null;
  const named = result.deficitHolders
    .map((holder) => `${holder.artifactId} (${holder.pins.join('+')}, ${holder.bytes}B)`)
    .join(', ');
  const unnamed = result.deficitHolderCount - result.deficitHolders.length;
  return (
    `! retention short by ${result.deficitBytes} bytes after removing ` +
    `${result.removedArtifacts} of ${result.plannedArtifacts} — held by ` +
    (named || 'nothing pinned: no candidate is eligible for removal') +
    (unnamed > 0 ? ` and ${unnamed} more` : '')
  );
}

/**
 * Where a kept generation stands in the verdict, lowest first: the serving release, then the window
 * the declaration asks for, then what only a pin holds, then what was meant to go and could not.
 * The line the bound draws falls on the last of them, so after a rollback — when the serving release
 * is not the newest — the excess is never the release that is serving.
 */
function keptRank(
  item: Pick<CapacityRetentionPlan['items'][number], 'action' | 'pins'>,
): number {
  if (item.action !== 'retain') return 3;
  if (item.pins.includes('active-release')) return 0;
  return item.pins.every((pin) => pin === 'minimum-generation') ? 1 : 2;
}

/**
 * Whether the declared generation bound held, and what holds the excess.
 *
 * `retainedReleases` was a ceiling only when nothing went wrong, and the only
 * way to learn otherwise was to look at the disk: cleanup reported a no-op and
 * a list of items each of which looked individually justified. The generations
 * the plan chose to keep are ordered (the serving release, the window, the
 * pinned, newest first within each), so "beyond the declared bound" is a
 * position in that list rather than a judgement about a pin, and every
 * generation above the line carries the pin that holds it and the reason.
 */
export function resolveRetentionVerdict(
  declaration: {
    retainedReleases: number;
    retention?: { rollbackGenerations: number } | undefined;
    /** What the node holds, whatever the project declares; absent when it names none. */
    nodeCeiling?: number | null | undefined;
  },
  capacityPlan: CapacityRetentionPlan,
  /**
   * What the removal actually did. A generation whose removal was refused is
   * still on the disk, so it is kept as far as the bound is concerned — judging
   * by the plan alone said `honoured` over a node holding five of two.
   */
  capacityResult?: Pick<CapacityRetentionResult, 'refusals'>,
): CleanupRetentionVerdict {
  const refused = new Map(
    (capacityResult?.refusals ?? []).map((refusal) => [
      refusal.artifactId,
      refusal.cause,
    ]),
  );
  const kept = capacityPlan.items
    .filter(
      (item) =>
        (item.class === 'release' || item.class === 'worktree') &&
        (item.action === 'retain' || refused.has(item.artifactId)),
    )
    .map((item) => {
      const cause = refused.get(item.artifactId);
      return cause ? { ...item, reason: `removal-refused: ${cause}` } : item;
    })
    .sort(
      (left, right) =>
        keptRank(left) - keptRank(right) || right.createdAt.localeCompare(left.createdAt),
    );
  const nodeCeiling = declaration.nodeCeiling ?? null;
  const allowed = allowedGenerations(declaration, nodeCeiling);
  return {
    declaredGenerations: declaredGenerations(declaration),
    nodeCeiling,
    keptGenerations: kept.length,
    status: kept.length > allowed ? 'exceeded' : 'honoured',
    extraGenerations: kept.slice(allowed).map((item) => ({
      sha: item.artifactId,
      pins: [...item.pins],
      reason: item.reason,
    })),
  };
}

/**
 * One locked cleanup pass, as the list of its stages.
 *
 * The six operations of `CleanupOperationSchema` are measured in this order and the report
 * schema checks that order: inventory (which also plans), release removal, interrupted
 * candidates, temporary link, prepare cache, runtime state. Each stage lives in
 * `cleanup/`; the state they share is the `CleanupRun`.
 */
async function cleanupReleasesLocked(
  options: ReleaseOptions,
  persistence?: CleanupRetentionPersistence,
  abandonedSha?: string,
  deferredDeletes: DeferredDelete[] = [],
): Promise<CleanupReport> {
  const run = openCleanupRun({
    options,
    nodeGenerationCeiling: await readNodeGenerationCeiling(options),
    persistence,
    abandonedSha,
    deferredDeletes,
  });
  const proposedPlan = await measure(run, 'inventory', () => inventoryAndPlan(run));
  const capacityPlan = persistence?.resumePlan ?? proposedPlan;
  await persistence?.planned(capacityPlan);
  /* Read before the removals add refusals of their own, which the report names apart. */
  const unjudged = unjudgedArtifacts(run);
  recordRetainedReleases(run, capacityPlan);
  const capacityResult = await measure(run, 'release-removal', () =>
    executeCapacityRetention({
      plan: capacityPlan,
      currentArtifacts: () => currentRetentionArtifacts(run),
      transition: persistence?.transition,
      remove: (artifact) => removeRetentionArtifact(run, artifact),
    }),
  );
  const interruptedCandidatesRemoved = await measure(run, 'interrupted-candidates', () =>
    countInterruptedCandidatesRemoved(run, capacityPlan),
  );
  const temporaryLinkRemoved = await measure(run, 'temporary-link', async () =>
    temporaryLinkWasRemoved(run, capacityPlan),
  );
  const prepareCachePrune = await measure(run, 'prepare-cache', async () =>
    summarizePrepareCachePrune(run, capacityPlan),
  );
  const runtimeStatePrune = await measure(run, 'runtime-state', () =>
    pruneRuntimeStateStage(run),
  );
  const retentionVerdict = resolveRetentionVerdict(
    {
      retainedReleases: options.project.retainedReleases,
      retention: options.project.retention,
      nodeCeiling: run.nodeGenerationCeiling,
    },
    capacityPlan,
    capacityResult,
  );
  const outcome = {
    capacityPlan,
    capacityResult,
    retentionVerdict,
    takenByNodeCeiling: releasesTakenByNodeCeiling({
      declared: retentionVerdict.declaredGenerations,
      kept: retentionVerdict.keptGenerations,
      removed: windowReleasesRemoved(run, capacityPlan),
    }),
    interruptedCandidatesRemoved,
    temporaryLinkRemoved,
    prepareCachePrune,
    runtimeStatePrune,
    unjudged,
  };
  const report = buildCleanupReport(run, outcome);
  announceCleanup(report, outcome, describeRetentionShortfall(capacityResult));
  return report;
}

/**
 * `abandonedSha` names a release this invocation has already given up on.
 *
 * Every other pin still applies — active, manifest, process-bound, retention
 * window. The one this suppresses is the invocation's own: an attempt is
 * written as `running` while its stages execute, so the failing run's cleanup
 * read its own record and pinned the very root it had just abandoned. That pin
 * exists to protect a rollback that can still happen, and here the run has
 * already rolled back to the previous release. Left in place it meant the
 * failing run could never give its checkout back, and the run that could was
 * the next successful one — on a host with no space, the run that never comes.
 */
export async function cleanupReleases(
  options: ReleaseOptions,
  persistence?: CleanupRetentionPersistence,
  abandonedSha?: string,
): Promise<CleanupReport> {
  const layout = createReleaseLayout(options);
  const deferredDeletes = await readLeftoverQuarantine(layout);
  let report: CleanupReport;
  let passEntered = false;
  try {
    report = await withRuntimeManifestRegistryLock(
      releaseRuntimeRoot(options.project),
      async () => {
        passEntered = true;
        const completed = await cleanupReleasesLocked(
          options,
          persistence,
          abandonedSha,
          deferredDeletes,
        );
        const retainedIds = retainedReleaseShas(completed);
        await publishRetainedInventories(options, persistence, completed, retainedIds);
        await convergeHostAppsCatalog(options, completed, retainedIds);
        return completed;
      },
    );
  } catch (error) {
    if (passEntered) await drainAfterRefusedPass(deferredDeletes);
    throw error;
  }
  await drainQuarantine(deferredDeletes);
  await sweepExpiredDeployments(options);
  if (options.nodeStateRoot) {
    const gc = await collectUnusedNodeRuntimes({
      nodeStateRoot: options.nodeStateRoot,
      extraRuntimeRoots: [layout.runtimeRoot],
    });
    if (gc.skippedReason !== null) {
      operatorLine(`! node runtime cleanup skipped: ${gc.skippedReason}`);
    } else if (gc.removed.length > 0) {
      operatorLine(
        `✓ removed ${gc.removed.length} unused node runtime(s): ${gc.removed.join(', ')}`,
      );
    }
  }
  return report;
}

/**
 * Deletes what is already in the trash when the locked pass itself was refused.
 *
 * Everything queued here left its registered path before the refusal: the leftovers of earlier
 * passes, and the artifacts this pass renamed away before one other artifact was refused. None
 * of it can be put back or served again, so the refusal of one release is no reason to keep the
 * rest; draining only after a completed pass let one worktree that kept refusing hold the whole
 * trash. It runs only once the pass held the registry lock and let it go, so no pass still holding
 * it can be between a rename and its restore. The refusal stays what the caller receives, class
 * and all, because the maintenance runner tells a yield from a failure by it; a drain that fails
 * too is said on the console and its entries stay for the next pass.
 */
async function drainAfterRefusedPass(
  deferredDeletes: readonly DeferredDelete[],
): Promise<void> {
  try {
    await drainQuarantine(deferredDeletes);
  } catch (drainFailure) {
    console.error(
      `! release cleanup was refused and the trash could not be drained either: ${
        drainFailure instanceof Error ? drainFailure.message : String(drainFailure)
      }`,
    );
  }
}
