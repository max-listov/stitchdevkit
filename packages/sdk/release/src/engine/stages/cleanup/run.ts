import type { RetentionArtifact } from '../../../release/capacity-retention-contract.ts';
import type {
  CleanupInventoryClassEvidence,
  CleanupOperation,
  CleanupReport,
} from '../../cleanup-schema.ts';
import type { ReleaseRetentionMetadata } from '../../evidence-schema.ts';
import { assertReleaseAdmissionIdle } from '../../gc-control.ts';
import { createReleaseLayout, type ReleaseLayout } from '../../layout.ts';
import type { ReleaseOptions } from '../../options-schema.ts';
import type { ReleaseTreeInventory } from '../../release-retention-inventory.ts';
import type { GitWorktreeEntry } from '../../worktree-inventory.ts';
import type { CleanupRetentionPersistence } from '../cleanup.ts';
import { inventoryOwnedChildren } from '../cleanup-owned-inventory.ts';

/** A release root found under the releases directory, newest first once scanned. */
export interface ReleaseRoot {
  sha: string;
  preparedAt: string;
  /** A registered worktree that never wrote its identity: an interrupted candidate. */
  interrupted: boolean;
}

/** What a retention artifact other than a release root points at, kept for revalidation and removal. */
interface RetentionTarget {
  target: string;
  identity: string;
  root: string;
  allowSymlink?: boolean;
}

/** A path moved into the GC trash that the caller deletes after the registry lock is released. */
export interface DeferredDelete {
  target: string;
  artifactId: string;
  expectedIdentity: string;
}

/**
 * Everything one locked cleanup pass knows, in the order the stages learn it.
 *
 * The inventory stages fill the scan and pin fields, the plan stage reads them, and the
 * removal stages add what they removed. A stage takes the run instead of a long parameter
 * list because each of them reads several of these facts and writes one or two; the field
 * comments say which stage owns the write.
 */
export interface CleanupRun {
  readonly options: ReleaseOptions;
  readonly layout: ReleaseLayout;
  /** The most generations the node lets any project keep, or null when it names no ceiling. */
  readonly nodeGenerationCeiling: number | null;
  readonly persistence: CleanupRetentionPersistence | undefined;
  /** A release this invocation already gave up on; its own `running` attempt does not pin it. */
  readonly abandonedSha: string | undefined;
  readonly deferredDeletes: DeferredDelete[];
  /**
   * Only the detached durable maintenance runner yields to deploy admission. Rollback and
   * explicit synchronous cleanup already own that deploy lock; treating their own lock as a
   * competitor would make them reject themselves.
   */
  readonly assertContinue: () => Promise<void>;
  readonly previousArtifacts: ReadonlyMap<string, RetentionArtifact>;

  /** Report evidence: the six measured operations in the order the schema expects. */
  readonly operations: CleanupReport['operations'];
  readonly candidates: CleanupReport['candidates'];
  readonly releaseInventoryEvidence: CleanupReport['releaseInventoryEvidence'];
  readonly inventoryClassTotals: Map<
    CleanupInventoryClassEvidence['class'],
    Omit<CleanupInventoryClassEvidence, 'class'>
  >;
  readonly reusedInventoryArtifacts: Set<string>;

  /** Written by the scan stage. */
  releases: ReleaseRoot[];
  activeSha: string | null;
  activeEvidenceMissing: boolean;
  worktrees: Map<string, GitWorktreeEntry>;

  /** Written by the pin stages; `keep` is the union of every reason to retain a release. */
  readonly keep: Set<string>;
  readonly processBound: Set<string>;
  readonly manifestActive: Set<string>;
  readonly manifestRollback: Set<string>;
  /** Retained releases no rollback can reach, with the refusal it would meet. */
  readonly unreachable: Map<string, string>;
  readonly unresolvedReleaseShas: Set<string>;
  readonly unresolvedAttemptIds: Set<string>;
  /** Stage logs of attempts still running: files being appended to while this pass reads them. */
  readonly liveStageLogs: Set<string>;
  readonly retentionMetadata: Map<string, ReleaseRetentionMetadata | null>;

  /** Written by the inventory stages. */
  retentionArtifacts: RetentionArtifact[];
  readonly releaseInventories: Map<string, ReleaseTreeInventory>;
  readonly retentionTargets: Map<string, RetentionTarget>;

  /** Written by the removal stages. */
  removedReleases: number;
  readonly reclaimedUnservedReleases: string[];
  readonly removedByClass: Map<RetentionArtifact['class'], number>;
}

export function openCleanupRun(input: {
  options: ReleaseOptions;
  nodeGenerationCeiling: number | null;
  persistence: CleanupRetentionPersistence | undefined;
  abandonedSha: string | undefined;
  deferredDeletes: DeferredDelete[];
}): CleanupRun {
  const layout = createReleaseLayout(input.options);
  return {
    options: input.options,
    layout,
    nodeGenerationCeiling: input.nodeGenerationCeiling,
    persistence: input.persistence,
    abandonedSha: input.abandonedSha,
    deferredDeletes: input.deferredDeletes,
    assertContinue: input.persistence
      ? () => assertReleaseAdmissionIdle(layout.runtimeRoot)
      : async () => undefined,
    previousArtifacts: new Map(
      (input.persistence?.previousPlan?.items ?? []).map((artifact) => [
        artifact.artifactId,
        artifact,
      ]),
    ),
    operations: [],
    candidates: [],
    releaseInventoryEvidence: [],
    inventoryClassTotals: new Map(),
    reusedInventoryArtifacts: new Set(),
    releases: [],
    activeSha: null,
    activeEvidenceMissing: false,
    worktrees: new Map(),
    keep: new Set(),
    processBound: new Set(),
    manifestActive: new Set(),
    manifestRollback: new Set(),
    unreachable: new Map(),
    unresolvedReleaseShas: new Set(),
    unresolvedAttemptIds: new Set(),
    liveStageLogs: new Set(),
    retentionMetadata: new Map(),
    retentionArtifacts: [],
    releaseInventories: new Map(),
    retentionTargets: new Map(),
    removedReleases: 0,
    reclaimedUnservedReleases: [],
    removedByClass: new Map(),
  };
}

/** Runs one of the six measured operations and records its duration even when it throws. */
export async function measure<T>(
  run: CleanupRun,
  id: CleanupOperation,
  action: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  try {
    return await action();
  } finally {
    run.operations.push({ id, durationMs: Date.now() - startedAt });
  }
}

/** Adds one measurement to the running total of an inventory class. */
export async function measureInventoryClass<T>(
  run: CleanupRun,
  artifactClass: CleanupInventoryClassEvidence['class'],
  action: () => Promise<T>,
  summarize: (value: T) => Omit<CleanupInventoryClassEvidence, 'class' | 'durationMs'>,
): Promise<T> {
  const startedAt = Date.now();
  const value = await action();
  const summary = summarize(value);
  const previous = run.inventoryClassTotals.get(artifactClass);
  run.inventoryClassTotals.set(artifactClass, {
    durationMs: (previous?.durationMs ?? 0) + (Date.now() - startedAt),
    artifacts: (previous?.artifacts ?? 0) + summary.artifacts,
    bytes:
      previous?.bytes === null || summary.bytes === null
        ? null
        : (previous?.bytes ?? 0) + summary.bytes,
    measuredArtifacts: (previous?.measuredArtifacts ?? 0) + summary.measuredArtifacts,
    reusedArtifacts: (previous?.reusedArtifacts ?? 0) + summary.reusedArtifacts,
  });
  return value;
}

/** Owned cache or staging children of one root; their targets and reuse are recorded on the run. */
export async function inventoryChildren(
  run: CleanupRun,
  input: Parameters<typeof inventoryOwnedChildren>[0],
): Promise<RetentionArtifact[]> {
  const result = await inventoryOwnedChildren(input, {
    stateRoot: run.layout.stateRoot,
    previousArtifacts: run.previousArtifacts,
  });
  for (const [id, target] of result.targets) run.retentionTargets.set(id, target);
  for (const id of result.reusedArtifactIds) run.reusedInventoryArtifacts.add(id);
  return result.artifacts;
}
