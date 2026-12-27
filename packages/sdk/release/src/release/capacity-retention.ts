import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import {
  type CapacityRetentionPlan,
  CapacityRetentionPlanSchema,
  type CapacityRetentionPolicy,
  CapacityRetentionPolicySchema,
  type CapacityRetentionResult,
  CapacityRetentionResultSchema,
  CapacitySchema,
  MAX_NAMED_DEFICIT_HOLDERS,
  type RetentionArtifact,
  type RetentionArtifactClass,
  RetentionArtifactClassSchema,
  RetentionArtifactSchema,
  type RetentionDeficitHolder,
} from './capacity-retention-contract.ts';

function canonicalArtifacts(artifacts: RetentionArtifact[]): RetentionArtifact[] {
  return [...artifacts].sort((left, right) =>
    left.artifactId.localeCompare(right.artifactId),
  );
}

function retentionInventoryDigest(artifacts: RetentionArtifact[]): string {
  return canonicalDigest(canonicalArtifacts(artifacts));
}

function usedPercent(capacity: z.infer<typeof CapacitySchema>): number {
  return ((capacity.totalBytes - capacity.freeBytes) / capacity.totalBytes) * 100;
}

function planItemArtifact(
  item: CapacityRetentionPlan['items'][number],
): RetentionArtifact {
  return RetentionArtifactSchema.parse({
    artifactId: item.artifactId,
    class: item.class,
    bytes: item.bytes,
    digest: item.digest,
    createdAt: item.createdAt,
    owner: item.owner,
    lifecycle: item.lifecycle,
    pins: item.pins,
  });
}

export function planCapacityRetention(input: {
  policy: CapacityRetentionPolicy;
  capacity: z.infer<typeof CapacitySchema>;
  artifacts: RetentionArtifact[];
}): CapacityRetentionPlan {
  const policy = CapacityRetentionPolicySchema.parse(input.policy);
  const capacity = CapacitySchema.parse(input.capacity);
  const artifacts = canonicalArtifacts(
    z.array(RetentionArtifactSchema).max(10_000).parse(input.artifacts),
  );
  const inventoryDigest = retentionInventoryDigest(artifacts);
  const policyDigest = canonicalDigest(policy);
  const ambiguous = artifacts.some((artifact) => artifact.owner === 'ambiguous');
  const lowWatermarkFree = Math.ceil(
    capacity.totalBytes * (1 - policy.lowUsedPercent / 100),
  );
  const pressure =
    usedPercent(capacity) >= policy.highUsedPercent ||
    capacity.freeBytes < policy.minimumFreeBytes;
  const targetFreeBytes = pressure
    ? Math.max(policy.minimumFreeBytes, lowWatermarkFree)
    : capacity.freeBytes;
  let requiredReclaimBytes = Math.max(0, targetFreeBytes - capacity.freeBytes);

  const classReclaim = new Map<RetentionArtifactClass, number>();
  const classPressure = new Set<RetentionArtifactClass>();
  for (const artifactClass of RetentionArtifactClassSchema.options) {
    const budget = policy.classBudgets[artifactClass];
    const bytes = artifacts
      .filter((artifact) => artifact.class === artifactClass)
      .reduce((total, artifact) => total + artifact.bytes, 0);
    const reclaim = budget && bytes > budget.highBytes ? bytes - budget.lowBytes : 0;
    classReclaim.set(artifactClass, reclaim);
    if (reclaim > 0) classPressure.add(artifactClass);
  }
  const expiredReclaimBytes = artifacts
    .filter(
      (artifact) =>
        artifact.lifecycle === 'eligible' &&
        artifact.owner === 'owned' &&
        artifact.pins.length === 0,
    )
    .reduce((total, artifact) => total + artifact.bytes, 0);
  requiredReclaimBytes = Math.max(
    requiredReclaimBytes,
    expiredReclaimBytes,
    [...classReclaim.values()].reduce((total, bytes) => total + bytes, 0),
  );

  const ordered = [...artifacts].sort(
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) ||
      left.artifactId.localeCompare(right.artifactId),
  );
  const selected = new Set<string>();
  let plannedReclaimBytes = 0;
  /*
   * An artifact nobody can judge is never selected, and it says nothing about the others: each of them
   * is owned, unpinned and outside the window by its own evidence. One unreadable receipt used to stop
   * the selection, and a node at 96 % of its disk kept eight generations of a project that holds two.
   */
  for (const artifact of ordered) {
    if (
      artifact.owner !== 'owned' ||
      artifact.pins.length > 0 ||
      artifact.lifecycle !== 'eligible'
    ) {
      continue;
    }
    const classNeed = classReclaim.get(artifact.class) ?? 0;
    if (classNeed <= 0 && plannedReclaimBytes >= requiredReclaimBytes) continue;
    selected.add(artifact.artifactId);
    plannedReclaimBytes += artifact.bytes;
    classReclaim.set(artifact.class, Math.max(0, classNeed - artifact.bytes));
  }
  const deficitBytes = Math.max(0, requiredReclaimBytes - plannedReclaimBytes);
  const pinnedBytes = artifacts
    .filter((artifact) => artifact.pins.length > 0)
    .reduce((total, artifact) => total + artifact.bytes, 0);
  const status: CapacityRetentionPlan['status'] =
    ambiguous && selected.size === 0
      ? 'ambiguous-owner'
      : deficitBytes === 0
        ? 'ready'
        : pinnedBytes > 0
          ? 'blocked-pins'
          : 'insufficient-headroom';
  const items = artifacts.map((artifact) => {
    const action = selected.has(artifact.artifactId) ? 'delete' : 'retain';
    const reason =
      artifact.owner === 'ambiguous'
        ? 'ambiguous-owner'
        : artifact.pins.length > 0
          ? 'hard-pin'
          : artifact.lifecycle === 'retained'
            ? 'minimum-retention'
            : action === 'delete'
              ? pressure
                ? 'capacity-pressure'
                : classPressure.has(artifact.class)
                  ? 'class-budget'
                  : 'expired-generation'
              : 'not-required';
    return { ...artifact, action, reason };
  });
  const content = {
    schema: 'capacity-retention-plan/v1',
    inventoryDigest,
    policyDigest,
    status,
    capacity,
    targetFreeBytes,
    requiredReclaimBytes,
    plannedReclaimBytes,
    deficitBytes,
    items,
  };
  return CapacityRetentionPlanSchema.parse({
    ...content,
    planId: `rgp1_${canonicalDigest(content)}`,
  });
}

/** Pinned artifacts, heaviest first, because that is the order they matter in. */
function namedDeficitHolders(plan: CapacityRetentionPlan): {
  holders: RetentionDeficitHolder[];
  count: number;
} {
  if (plan.deficitBytes === 0) return { holders: [], count: 0 };
  const pinned = plan.items
    .filter((item) => item.pins.length > 0)
    .sort(
      (left, right) =>
        right.bytes - left.bytes || left.artifactId.localeCompare(right.artifactId),
    );
  return {
    holders: pinned.slice(0, MAX_NAMED_DEFICIT_HOLDERS).map((item) => ({
      artifactId: item.artifactId,
      class: item.class,
      bytes: item.bytes,
      pins: [...item.pins],
    })),
    count: pinned.length,
  };
}

/** One shape for every exit, so no path can report a count without its context. */
function retentionResult(input: {
  plan: CapacityRetentionPlan;
  status: CapacityRetentionResult['status'];
  removedArtifacts: number;
  removedBytes: number;
  absentArtifacts: number;
  failedArtifactId: string | null;
  failure?: CapacityRetentionResult['failure'];
  refusals?: CapacityRetentionResult['refusals'];
}): CapacityRetentionResult {
  const shortfall = namedDeficitHolders(input.plan);
  return CapacityRetentionResultSchema.parse({
    schema: 'capacity-retention-result/v1',
    planId: input.plan.planId,
    status: input.status,
    plannedArtifacts: input.plan.items.filter((item) => item.action === 'delete').length,
    removedArtifacts: input.removedArtifacts,
    removedBytes: input.removedBytes,
    absentArtifacts: input.absentArtifacts,
    deficitBytes: input.plan.deficitBytes,
    deficitHolders: shortfall.holders,
    deficitHolderCount: shortfall.count,
    failedArtifactId: input.failedArtifactId,
    failure: input.failure ?? null,
    refusals: input.refusals ?? [],
  });
}

/**
 * Execute the deletions the plan decided on — every one of them, always.
 *
 * A plan that could not free as much as the watermark asked for used to free
 * nothing at all: the gate was `plan.status !== 'ready'`, and `ready` means the
 * planned bytes reached the target rather than that the planned items are sound.
 * They are sound either way. Each one was selected by a loop that had already
 * required it to be owned, unpinned and outside the retention window; a pin on
 * some *other* artifact cannot make this one less deletable. So the shortfall
 * cancelled decisions it had no bearing on, and partial reclamation — precisely
 * what a full disk needs — was unreachable by construction.
 *
 * Measured on one node at 100% of 150 GB: a project declaring three retained
 * releases held nine, the plan marked eight worktrees `capacity-pressure`,
 * removed none, and reported `completed | removed 0` while the two largest
 * holders on the machine were blocked the same way. The operator learned it
 * from `df`.
 *
 * `ambiguous-owner` is a different thing: there an artifact could not be judged and
 * nothing beside it was left to select, so there is nothing decided to carry out and
 * the status has to survive to say so. The other two statuses now mean what they read like — this is what was
 * reclaimed, this is what is still missing, and these are the pins holding it.
 */
export async function executeCapacityRetention(input: {
  plan: CapacityRetentionPlan;
  currentArtifacts: () => Promise<RetentionArtifact[]>;
  remove: (artifact: RetentionArtifact) => Promise<'removed' | 'absent' | 'stale'>;
  transition?: (input: {
    artifactId: string;
    status: 'removing' | 'removed' | 'absent' | 'failed';
    removedBytes: number;
  }) => Promise<void>;
}): Promise<CapacityRetentionResult> {
  const plan = CapacityRetentionPlanSchema.parse(input.plan);
  if (plan.status === 'ambiguous-owner') {
    return retentionResult({
      plan,
      status: 'ambiguous-owner',
      removedArtifacts: 0,
      removedBytes: 0,
      absentArtifacts: 0,
      failedArtifactId: null,
    });
  }
  const validateCurrent = async (): Promise<{
    currentById: Map<string, RetentionArtifact> | null;
    failure: CapacityRetentionResult['failure'];
  }> => {
    const current = z
      .array(RetentionArtifactSchema)
      .max(10_000)
      .parse(await input.currentArtifacts());
    const plannedById = new Map(plan.items.map((item) => [item.artifactId, item]));
    const currentById = new Map(
      current.map((artifact) => [artifact.artifactId, artifact]),
    );
    for (const artifact of current) {
      const planned = plannedById.get(artifact.artifactId);
      if (!planned) {
        return {
          currentById: null,
          failure: {
            operation: 'revalidate',
            artifactId: artifact.artifactId,
            expectedIdentity: plan.inventoryDigest,
            observedIdentity: canonicalDigest(artifact),
            cause: 'unplanned artifact appeared after retention inventory',
          },
        };
      }
      const plannedArtifact = planItemArtifact(planned);
      if (canonicalDigest(artifact) !== canonicalDigest(plannedArtifact)) {
        return {
          currentById: null,
          failure: {
            operation: 'revalidate',
            artifactId: artifact.artifactId,
            expectedIdentity: canonicalDigest(plannedArtifact),
            observedIdentity: canonicalDigest(artifact),
            cause: 'artifact identity changed after retention inventory',
          },
        };
      }
    }
    for (const item of plan.items) {
      if (item.action === 'retain' && !currentById.has(item.artifactId)) {
        return {
          currentById: null,
          failure: {
            operation: 'revalidate',
            artifactId: item.artifactId,
            expectedIdentity: canonicalDigest(planItemArtifact(item)),
            observedIdentity: null,
            cause: 'retained artifact disappeared after retention inventory',
          },
        };
      }
    }
    return { currentById, failure: null };
  };
  let current = await validateCurrent();
  let currentById = current.currentById;
  if (!currentById) {
    return retentionResult({
      plan,
      status: 'stale-plan',
      removedArtifacts: 0,
      removedBytes: 0,
      absentArtifacts: 0,
      failedArtifactId: null,
      failure: current.failure,
    });
  }
  let removedArtifacts = 0;
  let removedBytes = 0;
  let absentArtifacts = 0;
  const refused: NonNullable<CapacityRetentionResult['failure']>[] = [];
  for (const item of plan.items.filter((candidate) => candidate.action === 'delete')) {
    current = await validateCurrent();
    currentById = current.currentById;
    if (!currentById) {
      return retentionResult({
        plan,
        status: removedArtifacts > 0 ? 'partial' : 'stale-plan',
        removedArtifacts,
        removedBytes,
        absentArtifacts,
        failedArtifactId: item.artifactId,
        failure: current.failure ?? {
          operation: 'revalidate',
          artifactId: item.artifactId,
          expectedIdentity: canonicalDigest(planItemArtifact(item)),
          observedIdentity: null,
          cause: 'retention inventory became stale before removal',
        },
      });
    }
    const artifact = currentById.get(item.artifactId);
    const plannedArtifact = planItemArtifact(item);
    if (!artifact) {
      absentArtifacts += 1;
      await input.transition?.({
        artifactId: item.artifactId,
        status: 'absent',
        removedBytes: 0,
      });
      continue;
    }
    if (canonicalDigest(artifact) !== canonicalDigest(plannedArtifact)) {
      return retentionResult({
        plan,
        status: removedArtifacts > 0 ? 'partial' : 'stale-plan',
        removedArtifacts,
        removedBytes,
        absentArtifacts,
        failedArtifactId: item.artifactId,
        failure: {
          operation: 'revalidate',
          artifactId: item.artifactId,
          expectedIdentity: canonicalDigest(plannedArtifact),
          observedIdentity: canonicalDigest(artifact),
          cause: 'selected artifact identity changed before removal',
        },
      });
    }
    try {
      await input.transition?.({
        artifactId: item.artifactId,
        status: 'removing',
        removedBytes: 0,
      });
      const outcome = await input.remove(artifact);
      if (outcome === 'stale') {
        await input.transition?.({
          artifactId: item.artifactId,
          status: 'failed',
          removedBytes: 0,
        });
        return retentionResult({
          plan,
          status: removedArtifacts > 0 ? 'partial' : 'stale-plan',
          removedArtifacts,
          removedBytes,
          absentArtifacts,
          failedArtifactId: item.artifactId,
          failure: {
            operation: 'revalidate',
            artifactId: item.artifactId,
            expectedIdentity: canonicalDigest(plannedArtifact),
            observedIdentity: canonicalDigest(artifact),
            cause: 'selected artifact changed during removal',
          },
        });
      }
      if (outcome === 'removed') {
        removedArtifacts += 1;
        removedBytes += artifact.bytes;
        await input.transition?.({
          artifactId: item.artifactId,
          status: 'removed',
          removedBytes: artifact.bytes,
        });
      } else {
        absentArtifacts += 1;
        await input.transition?.({
          artifactId: item.artifactId,
          status: 'absent',
          removedBytes: 0,
        });
      }
    } catch (error) {
      await input.transition?.({
        artifactId: item.artifactId,
        status: 'failed',
        removedBytes: 0,
      });
      refused.push({
        operation: 'remove',
        artifactId: item.artifactId,
        expectedIdentity: canonicalDigest(plannedArtifact),
        observedIdentity: canonicalDigest(artifact),
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const [firstRefusal] = refused;
  return retentionResult({
    plan,
    status: firstRefusal
      ? 'partial'
      : plan.status === 'ready'
        ? 'completed'
        : plan.status,
    removedArtifacts,
    removedBytes,
    absentArtifacts,
    failedArtifactId: firstRefusal?.artifactId ?? null,
    failure: firstRefusal ?? null,
    refusals: refused.map(({ artifactId, cause }) => ({ artifactId, cause })),
  });
}
