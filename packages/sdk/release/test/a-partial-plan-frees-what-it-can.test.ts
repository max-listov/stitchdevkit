import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { describeRetentionShortfall } from '../src/engine/stages/cleanup.ts';
import {
  executeCapacityRetention,
  planCapacityRetention,
} from '../src/release/capacity-retention.ts';
import {
  type CapacityRetentionPolicy,
  CapacityRetentionResultSchema,
  type RetentionArtifact,
} from '../src/release/capacity-retention-contract.ts';

const policy: CapacityRetentionPolicy = {
  schemaVersion: 1,
  rollbackGenerations: 2,
  evidenceTtlDays: 30,
  minimumFreeBytes: 200,
  highUsedPercent: 80,
  lowUsedPercent: 60,
  classBudgets: {
    release: { highBytes: 100_000, lowBytes: 100_000 },
    worktree: { highBytes: 100_000, lowBytes: 100_000 },
    'origin-object': { highBytes: 100_000, lowBytes: 100_000 },
    'prepare-cache': { highBytes: 100_000, lowBytes: 100_000 },
    'build-cache': { highBytes: 100_000, lowBytes: 100_000 },
    'gate-cache': { highBytes: 100_000, lowBytes: 100_000 },
    evidence: { highBytes: 100_000, lowBytes: 100_000 },
  },
};

function artifact(input: {
  id: string;
  artifactClass?: RetentionArtifact['class'];
  bytes?: number;
  created?: number;
  pins?: RetentionArtifact['pins'];
  owner?: RetentionArtifact['owner'];
  lifecycle?: RetentionArtifact['lifecycle'];
}): RetentionArtifact {
  return {
    artifactId: input.id,
    class: input.artifactClass ?? 'release',
    bytes: input.bytes ?? 100,
    digest: createHash('sha256').update(input.id).digest('hex'),
    createdAt: new Date(Date.UTC(2026, 7, 1, 0, input.created ?? 0)).toISOString(),
    owner: input.owner ?? 'owned',
    lifecycle: input.lifecycle ?? 'eligible',
    pins: input.pins ?? [],
  };
}

/**
 * The inventory that produced the report: evidence pinned beyond any hope of
 * reaching the watermark, and generations nothing holds sitting behind it.
 */
function inventoryWithUnreachableTarget(): RetentionArtifact[] {
  return [
    artifact({
      id: 'held-evidence',
      artifactClass: 'evidence',
      bytes: 700,
      pins: ['unresolved-invocation'],
      lifecycle: 'retained',
    }),
    artifact({ id: 'old-a', artifactClass: 'worktree', bytes: 50, created: 1 }),
    artifact({ id: 'old-b', artifactClass: 'worktree', bytes: 50, created: 2 }),
  ];
}

function planOver(artifacts: RetentionArtifact[], freeBytes = 0) {
  return planCapacityRetention({
    policy,
    capacity: { totalBytes: 1_000, freeBytes },
    artifacts,
  });
}

async function executeAgainst(artifacts: RetentionArtifact[], freeBytes = 0) {
  const removed: string[] = [];
  const result = await executeCapacityRetention({
    plan: planOver(artifacts, freeBytes),
    currentArtifacts: async () => artifacts,
    remove: async (candidate) => {
      removed.push(candidate.artifactId);
      return 'removed';
    },
  });
  return { removed, result };
}

/**
 * A plan that cannot free everything used to free nothing.
 *
 * `ready` means the planned bytes reached the watermark, not that the planned
 * items are sound — and they are sound either way, because each was selected by
 * a loop that already required it to be owned, unpinned and outside the
 * retention window. Gating execution on the total made a pin on one artifact
 * cancel decisions about every other one, so partial reclamation, which is
 * exactly what a full disk needs, could not happen at all.
 *
 * Measured on one node at 100% of 150 GB: a project declaring three retained
 * releases held nine, the plan marked eight worktrees `capacity-pressure`,
 * removed none, and reported `completed | removed 0`.
 */
describe('a plan that cannot free everything frees what it can', () => {
  test('candidates behind an unreachable target are removed anyway', async () => {
    const { removed, result } = await executeAgainst(inventoryWithUnreachableTarget());

    expect(removed).toEqual(['old-a', 'old-b']);
    expect(result.removedArtifacts).toBe(2);
    expect(result.removedBytes).toBe(100);
  });

  /* The shortfall survives the removals: it is reported, not cancelled by them. */
  test('what could not be freed is still stated as a deficit', async () => {
    const { result } = await executeAgainst(inventoryWithUnreachableTarget());

    expect(result.status).toBe('blocked-pins');
    expect(result.deficitBytes).toBeGreaterThan(0);
    expect(result.plannedArtifacts).toBe(2);
  });

  test('the pins that hold the deficit are named, with class and reason', async () => {
    const { result } = await executeAgainst(inventoryWithUnreachableTarget());

    expect(result.deficitHolders).toEqual([
      {
        artifactId: 'held-evidence',
        class: 'evidence',
        bytes: 700,
        pins: ['unresolved-invocation'],
      },
    ]);
    expect(result.deficitHolderCount).toBe(1);
  });

  /**
   * The acceptance the task was filed for: a node declaring three generations
   * and holding nine ends up holding three. Six are eligible and unpinned, and
   * every one of them is behind a deficit no plan on that node can close.
   */
  test('nine generations under a declared three leave three', async () => {
    const generations = [
      artifact({
        id: 'held-evidence',
        artifactClass: 'evidence',
        bytes: 700,
        pins: ['unresolved-invocation'],
        lifecycle: 'retained',
      }),
      artifact({
        id: 'gen-active',
        pins: ['active-release'],
        lifecycle: 'retained',
        created: 9,
      }),
      artifact({
        id: 'gen-rollback',
        pins: ['rollback-generation'],
        lifecycle: 'retained',
        created: 8,
      }),
      artifact({
        id: 'gen-bound',
        pins: ['process-binding'],
        lifecycle: 'retained',
        created: 7,
      }),
      ...Array.from({ length: 6 }, (_, index) =>
        artifact({ id: `gen-old-${index}`, bytes: 10, created: index }),
      ),
    ];

    const { removed, result } = await executeAgainst(generations);

    expect(removed).toHaveLength(6);
    expect(result.status).toBe('blocked-pins');
    expect(
      generations.filter(
        (entry) => entry.class === 'release' && !removed.includes(entry.artifactId),
      ),
    ).toHaveLength(3);
  });

  /* Deficit is a property of the plan, so an idle disk keeps naming nobody. */
  test('a plan that reaches its target names no holder at all', async () => {
    const { result } = await executeAgainst(
      [artifact({ id: 'old-a', bytes: 500, created: 1 })],
      100,
    );

    expect(result.status).toBe('completed');
    expect(result.deficitBytes).toBe(0);
    expect(result.deficitHolders).toEqual([]);
  });

  /** One artifact nobody can judge is kept, and it is no reason to keep the ones that were judged. */
  test('an ambiguous artifact stays and the judged ones go', () => {
    const plan = planOver([
      artifact({ id: 'foreign', owner: 'ambiguous', bytes: 1_000 }),
      artifact({ id: 'ours', bytes: 1_000 }),
    ]);
    expect(plan.items.map(({ artifactId, action }) => [artifactId, action])).toEqual([
      ['foreign', 'retain'],
      ['ours', 'delete'],
    ]);
    expect(plan.status).not.toBe('ambiguous-owner');
  });

  /** With nothing beside it to select, nothing is decided, and the status has to survive to say so. */
  test('ambiguous ownership still refuses before any mutation', async () => {
    let mutations = 0;
    const result = await executeCapacityRetention({
      plan: planOver([artifact({ id: 'foreign', owner: 'ambiguous', bytes: 1_000 })]),
      currentArtifacts: async () => [],
      remove: async () => {
        mutations += 1;
        return 'removed';
      },
    });

    expect(result.status).toBe('ambiguous-owner');
    expect(result.plannedArtifacts).toBe(0);
    expect(mutations).toBe(0);
  });
});

const silentResult = {
  schema: 'capacity-retention-result/v1',
  planId: `rgp1_${'a'.repeat(64)}`,
  removedArtifacts: 0,
  removedBytes: 0,
  absentArtifacts: 0,
  failedArtifactId: null,
};

/**
 * The reading the report gave, made unspeakable.
 *
 * `removedReleases: 0` is the same sentence whether nothing was eligible or
 * eight artifacts were decided and none carried out, and the operator has no
 * way to tell the two apart. So the pair that used to be writable is refused by
 * the schema rather than left to a reader's judgement.
 */
describe('a result cannot claim completion while contradicting itself', () => {
  test('deleting nothing out of a non-empty delete list is not completion', () => {
    expect(() =>
      CapacityRetentionResultSchema.parse({
        ...silentResult,
        status: 'completed',
        plannedArtifacts: 8,
      }),
    ).toThrow('retention-result-silent');
  });

  test('a leftover deficit is not completion either', () => {
    expect(() =>
      CapacityRetentionResultSchema.parse({
        ...silentResult,
        status: 'completed',
        deficitBytes: 1,
      }),
    ).toThrow('retention-result-overstated');
  });

  test('named holders cannot outnumber the holders counted', () => {
    expect(() =>
      CapacityRetentionResultSchema.parse({
        ...silentResult,
        status: 'blocked-pins',
        deficitBytes: 1,
        deficitHolders: [
          {
            artifactId: 'held',
            class: 'evidence',
            bytes: 1,
            pins: ['operator-retention'],
          },
        ],
        deficitHolderCount: 0,
      }),
    ).toThrow('must cover the named holders');
  });

  /* A result written before these fields existed still reads as what it was. */
  test('a historical result parses unchanged', () => {
    const parsed = CapacityRetentionResultSchema.parse({
      ...silentResult,
      status: 'completed',
    });

    expect(parsed.plannedArtifacts).toBe(0);
    expect(parsed.deficitBytes).toBe(0);
    expect(parsed.deficitHolders).toEqual([]);
  });
});

/**
 * What the operator sees, because a JSON field nobody reads is not a report.
 *
 * The verdict about generations is already spoken on the console for the same
 * reason: the condition all of this exists for is a node running out of space,
 * and the person reading that console is the one who can still act on it.
 */
describe('the shortfall is said out loud', () => {
  test('the line names the count, the bytes and every holder', async () => {
    const { result } = await executeAgainst(inventoryWithUnreachableTarget());

    expect(describeRetentionShortfall(result)).toContain('removing 2 of 2');
    expect(describeRetentionShortfall(result)).toContain(
      'held-evidence (unresolved-invocation, 700B)',
    );
  });

  test('a run with nothing left to reclaim says nothing', async () => {
    const { result } = await executeAgainst(
      [artifact({ id: 'old-a', bytes: 500, created: 1 })],
      100,
    );

    expect(describeRetentionShortfall(result)).toBeNull();
    expect(describeRetentionShortfall(null)).toBeNull();
  });

  /* A deficit with no pin at all is a different sentence, not a blank one. */
  test('a deficit nothing holds still explains itself', () => {
    const line = describeRetentionShortfall(
      CapacityRetentionResultSchema.parse({
        ...silentResult,
        status: 'insufficient-headroom',
        deficitBytes: 42,
      }),
    );

    expect(line).toContain('no candidate is eligible for removal');
  });

  /* Truncation is stated rather than performed silently. */
  test('holders beyond the named ones are counted', () => {
    const line = describeRetentionShortfall(
      CapacityRetentionResultSchema.parse({
        ...silentResult,
        status: 'blocked-pins',
        deficitBytes: 9,
        deficitHolders: [
          {
            artifactId: 'held',
            class: 'evidence',
            bytes: 9,
            pins: ['operator-retention'],
          },
        ],
        deficitHolderCount: 40,
      }),
    );

    expect(line).toContain('and 39 more');
  });
});
