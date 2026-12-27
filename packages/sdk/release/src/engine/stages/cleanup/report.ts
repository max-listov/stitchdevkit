import path from 'node:path';
import {
  attachMaintenanceEvidenceReference,
  maintenanceEvidenceDigest,
} from '../../../node/release/maintenance-evidence.ts';
import type {
  CapacityRetentionPlan,
  CapacityRetentionResult,
} from '../../../release/capacity-retention-contract.ts';
import {
  type CleanupInventoryClassEvidence,
  type CleanupReport,
  CleanupReportSchema,
  type CleanupRetentionVerdict,
} from '../../cleanup-schema.ts';
import { operatorLine } from '../../command-output.ts';
import type { PrepareCachePrune } from './removal-accounting.ts';
import type { CleanupRun } from './run.ts';
import type { RuntimeStatePrune } from './runtime-state.ts';

/** Inventory classes in the order the report lists them. */
const INVENTORY_CLASS_ORDER: CleanupInventoryClassEvidence['class'][] = [
  'release-root',
  'prepare-cache',
  'build-cache',
  'gate-cache',
  'evidence',
  'capacity',
  'dependency-store',
];

/** Something on the disk this pass could not judge, so it stays: where it is, and why. */
export interface UnjudgedArtifact {
  path: string;
  reason: string;
}

/** What could not be judged: the refused release roots, and names no root of ours should hold. */
export function unjudgedArtifacts(run: CleanupRun): UnjudgedArtifact[] {
  const refused = run.candidates
    .filter(({ outcome }) => outcome === 'refused')
    .map(({ sha, reason }) => ({
      path: path.join(run.layout.releasesRoot, sha),
      reason,
    }));
  const strangers = run.retentionArtifacts.flatMap(({ artifactId, owner }) => {
    const target = run.retentionTargets.get(artifactId)?.target;
    return owner === 'ambiguous' && target !== undefined
      ? [{ path: target, reason: 'this engine writes no such name here' }]
      : [];
  });
  return [...refused, ...strangers];
}

function describeUnjudged(unjudged: readonly UnjudgedArtifact[]): string {
  return (
    '! not judged, so kept; remove each by hand once nothing needs it: ' +
    unjudged.map((entry) => `${entry.path} (${entry.reason})`).join('; ')
  );
}

/** What the removal stages produced, next to what the run accumulated. */
interface CleanupOutcome {
  capacityPlan: CapacityRetentionPlan;
  capacityResult: CapacityRetentionResult;
  retentionVerdict: CleanupRetentionVerdict;
  /** The releases removed because the node's ceiling is lower than what the project declares. */
  takenByNodeCeiling: string[];
  interruptedCandidatesRemoved: number;
  temporaryLinkRemoved: boolean;
  prepareCachePrune: PrepareCachePrune;
  runtimeStatePrune: RuntimeStatePrune;
  unjudged: readonly UnjudgedArtifact[];
}

/**
 * The report document of a finished pass, parsed by its schema.
 *
 * The maintenance runner (the one with persistence) attaches the reference of the evidence it
 * will store; a synchronous cleanup has none.
 */
export function buildCleanupReport(
  run: CleanupRun,
  outcome: CleanupOutcome,
): CleanupReport {
  const { prepareCachePrune, runtimeStatePrune } = outcome;
  const inventoryClasses = INVENTORY_CLASS_ORDER.flatMap((artifactClass) => {
    const evidence = run.inventoryClassTotals.get(artifactClass);
    return evidence ? [{ class: artifactClass, ...evidence }] : [];
  });
  const parsed = CleanupReportSchema.parse({
    evidenceReference: null,
    inspectedReleases: run.releases.length,
    retainedReleases: run.releases.length - run.removedReleases,
    retention: outcome.retentionVerdict,
    removedReleases: run.removedReleases,
    interruptedCandidatesRemoved: outcome.interruptedCandidatesRemoved,
    temporaryLinkRemoved: outcome.temporaryLinkRemoved,
    retainedPrepareCacheEntries: prepareCachePrune.retainedEntries,
    removedPrepareCacheEntries: prepareCachePrune.removedEntries,
    removedRunnerDirectories: runtimeStatePrune.removedRunnerDirectories,
    removedStaleBuildStaging: runtimeStatePrune.removedStaleBuildStaging,
    removedAttemptLogs: runtimeStatePrune.removedAttemptLogs,
    removedInvocationPointers: runtimeStatePrune.removedInvocationPointers,
    removedSnapshotRefs: runtimeStatePrune.removedSnapshotRefs,
    removedReleaseInventoryIndexes: runtimeStatePrune.removedReleaseInventoryIndexes,
    removedDependencyObjects: runtimeStatePrune.dependencyContent.removedObjects,
    removedDependencyRefs: runtimeStatePrune.dependencyContent.removedRefs,
    removedDependencyEvidence: runtimeStatePrune.dependencyContent.removedEvidence,
    retainedDependencyObjects: runtimeStatePrune.dependencyContent.retainedObjects,
    releaseInventoryEvidence: run.releaseInventoryEvidence.sort((left, right) =>
      left.artifactId.localeCompare(right.artifactId),
    ),
    inventoryClasses,
    reclaimedUnservedReleases: [...run.reclaimedUnservedReleases].sort(),
    capacityPlan: outcome.capacityPlan,
    capacityResult: outcome.capacityResult,
    candidates: run.candidates,
    operations: run.operations,
  });
  return run.persistence ? attachMaintenanceEvidenceReference(parsed) : parsed;
}

/** The one JSON line the operator and the maintenance log read: counts, sources, capacity and the evidence digest. */
function printCleanupSummary(report: CleanupReport): void {
  const inventorySources = report.releaseInventoryEvidence.reduce(
    (counts, entry) => {
      counts[entry.source] += 1;
      return counts;
    },
    { measured: 0, 'durable-index': 0 },
  );
  operatorLine(
    JSON.stringify({
      releaseCleanup: {
        mode: report.mode,
        intentId: report.intentId,
        inspectedReleases: report.inspectedReleases,
        retainedReleases: report.retainedReleases,
        removedReleases: report.removedReleases,
        retention: report.retention,
        inventory: {
          artifacts: report.releaseInventoryEvidence.length,
          bytes: report.releaseInventoryEvidence.reduce(
            (total, entry) => total + entry.bytes,
            0,
          ),
          sources: inventorySources,
          classes: report.inventoryClasses ?? [],
        },
        capacity: report.capacityResult
          ? {
              status: report.capacityResult.status,
              removedArtifacts: report.capacityResult.removedArtifacts,
              removedBytes: report.capacityResult.removedBytes,
              deficitBytes: report.capacityResult.deficitBytes,
              refusals: report.capacityResult.refusals,
            }
          : null,
        topArtifacts:
          report.capacityPlan?.items
            .toSorted((left, right) => right.bytes - left.bytes)
            .slice(0, 5)
            .map((item) => ({
              artifactId: item.artifactId,
              class: item.class,
              bytes: item.bytes,
              action: item.action,
            })) ?? [],
        operations: report.operations,
        evidenceReference: report.evidenceReference,
        evidenceDigest: maintenanceEvidenceDigest(report),
      },
    }),
  );
}

/**
 * Said out loud, not only filed: the condition retention exists for is a node running out of
 * disk, and the operator reading that console is the one who can act on it before it does.
 */
function describeRetentionExcess(verdict: CleanupRetentionVerdict): string {
  return (
    `! retention exceeded: declared ${verdict.declaredGenerations}, ${verdict.nodeCeiling == null ? '' : `node ceiling ${verdict.nodeCeiling}, `}keeping ${verdict.keptGenerations} — ` +
    verdict.extraGenerations
      .map(
        (entry) =>
          `${entry.sha.slice(0, 12)} (${entry.pins.join('+') || 'no pin'}: ${entry.reason})`,
      )
      .join(', ')
  );
}

/**
 * Said when the node held fewer generations than the project asked for, so a project that declares
 * four and sees two on disk reads why, and which generations the ceiling took. Only those: a release
 * removed for another reason is not the ceiling's doing and is on the candidates.
 */
function describeNodeCeiling(
  verdict: CleanupRetentionVerdict,
  taken: readonly string[],
): string {
  return (
    `✓ node retention ceiling ${verdict.nodeCeiling} applied: the project declares ${verdict.declaredGenerations}, keeping ${verdict.keptGenerations}` +
    (taken.length > 0
      ? `; taken by the ceiling ${taken.map((sha) => sha.slice(0, 12)).join(', ')}`
      : '')
  );
}

/**
 * The refusal of a cleanup that stopped. It names the artifact the pass stopped before and, when
 * the revalidation that stopped it found another artifact changed, that one too: the next item
 * on the plan is where the pass was, the changed one is why, and naming only the first sent the
 * reader to an artifact nothing had touched.
 */
export function cleanupFailureMessage(input: {
  status: string;
  planId: string;
  failedArtifactId: string | null;
  failure: { artifactId: string; cause: string } | null;
  refusals: readonly unknown[];
}): string {
  const failure = input.failure;
  const stoppedAt = input.failedArtifactId ?? failure?.artifactId ?? input.planId;
  const why = !failure
    ? ''
    : failure.artifactId === stoppedAt
      ? `: ${failure.cause}`
      : ` (stopped before it): ${failure.artifactId}: ${failure.cause}`;
  const more =
    input.refusals.length > 1 ? ` (and ${input.refusals.length - 1} more refused)` : '';
  return `Release cleanup ${input.status}: ${stoppedAt}${why}${more}`;
}

/**
 * Prints the pass for the operator and refuses a pass that did not complete.
 *
 * The summary line is printed first so a refused pass still leaves its evidence on the
 * console. A partial or stale plan then throws; a completed one adds the reclaimed releases,
 * the retention shortfall and the exceeded bound when there are any.
 */
export function announceCleanup(
  report: CleanupReport,
  outcome: CleanupOutcome,
  shortfall: string | null,
): void {
  const { capacityResult, retentionVerdict } = outcome;
  printCleanupSummary(report);
  if (capacityResult.status === 'partial' || capacityResult.status === 'stale-plan') {
    throw new Error(
      cleanupFailureMessage({ ...capacityResult, planId: outcome.capacityPlan.planId }),
    );
  }
  if (report.reclaimedUnservedReleases.length > 0) {
    operatorLine(
      `✓ reclaimed ${report.reclaimedUnservedReleases.length} release root(s) nothing ever served: ${report.reclaimedUnservedReleases.map((sha) => sha.slice(0, 12)).join(', ')}`,
    );
  }
  if (shortfall) operatorLine(shortfall);
  if (
    retentionVerdict.nodeCeiling != null &&
    retentionVerdict.nodeCeiling < retentionVerdict.declaredGenerations
  )
    operatorLine(describeNodeCeiling(retentionVerdict, outcome.takenByNodeCeiling));
  if (retentionVerdict.status === 'exceeded')
    operatorLine(describeRetentionExcess(retentionVerdict));
  if (outcome.unjudged.length > 0) operatorLine(describeUnjudged(outcome.unjudged));
  operatorLine('✓ release cleanup complete');
}
