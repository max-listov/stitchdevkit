import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { resolveRetentionVerdict } from '../src/engine/stages/cleanup.ts';
import {
  executeCapacityRetention,
  planCapacityRetention,
} from '../src/release/capacity-retention.ts';
import {
  CapacityRetentionPlanSchema,
  type CapacityRetentionPolicy,
  CapacityRetentionPolicySchema,
  type RetentionArtifact,
} from '../src/release/capacity-retention-contract.ts';

/** Only the two declaration fields the verdict reads; nothing else is touched. */
function declaration(
  retainedReleases: number,
  retention?: CapacityRetentionPolicy,
): { retainedReleases: number; retention?: { rollbackGenerations: number } } {
  return { retainedReleases, ...(retention ? { retention } : {}) };
}

const classes = [
  'release',
  'worktree',
  'origin-object',
  'prepare-cache',
  'build-cache',
  'gate-cache',
  'evidence',
] satisfies RetentionArtifact['class'][];

const policy: CapacityRetentionPolicy = {
  schemaVersion: 1,
  rollbackGenerations: 2,
  evidenceTtlDays: 30,
  minimumFreeBytes: 200,
  highUsedPercent: 80,
  lowUsedPercent: 60,
  classBudgets: {
    release: { highBytes: 1_000, lowBytes: 800 },
    worktree: { highBytes: 50, lowBytes: 0 },
    'origin-object': { highBytes: 50, lowBytes: 0 },
    'prepare-cache': { highBytes: 50, lowBytes: 0 },
    'build-cache': { highBytes: 50, lowBytes: 0 },
    'gate-cache': { highBytes: 50, lowBytes: 0 },
    evidence: { highBytes: 50, lowBytes: 0 },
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

describe('capacity retention planner', () => {
  test('defaults to one rollback generation and accepts explicit larger floors', () => {
    expect(
      CapacityRetentionPolicySchema.parse({
        ...policy,
        rollbackGenerations: undefined,
      }).rollbackGenerations,
    ).toBe(1);
    expect(
      CapacityRetentionPolicySchema.parse({
        ...policy,
        rollbackGenerations: 3,
      }).rollbackGenerations,
    ).toBe(3);
  });

  test('protects active and two rollback generations while reclaiming every artifact class', () => {
    const artifacts = [
      artifact({ id: 'active', pins: ['active-release'], lifecycle: 'retained' }),
      artifact({
        id: 'rollback-1',
        pins: ['rollback-generation'],
        lifecycle: 'retained',
      }),
      artifact({
        id: 'rollback-2',
        pins: ['rollback-generation'],
        lifecycle: 'retained',
      }),
      ...classes.map((artifactClass, index) =>
        artifact({
          id: `old-${artifactClass}`,
          artifactClass,
          bytes: 100,
          created: index,
        }),
      ),
    ];
    const plan = planCapacityRetention({
      policy,
      capacity: { totalBytes: 1_000, freeBytes: 100 },
      artifacts,
    });
    expect(plan.status).toBe('ready');
    expect(plan.targetFreeBytes).toBe(400);
    expect(
      plan.items
        .filter((item) => item.action === 'retain')
        .map((item) => item.artifactId),
    ).toEqual(['active', 'rollback-1', 'rollback-2']);
    expect(
      new Set(
        plan.items.filter((item) => item.action === 'delete').map((item) => item.class),
      ),
    ).toEqual(new Set(classes));
  });

  test('fails closed before mutation for ambiguous ownership and pin deficit', async () => {
    const ambiguous = planCapacityRetention({
      policy,
      capacity: { totalBytes: 1_000, freeBytes: 0 },
      artifacts: [artifact({ id: 'foreign', owner: 'ambiguous', bytes: 1_000 })],
    });
    expect(ambiguous.status).toBe('ambiguous-owner');
    let mutations = 0;
    expect(
      await executeCapacityRetention({
        plan: ambiguous,
        currentArtifacts: async () => [],
        remove: async () => {
          mutations += 1;
          return 'removed';
        },
      }),
    ).toMatchObject({ status: 'ambiguous-owner', removedArtifacts: 0 });
    expect(mutations).toBe(0);

    const pinned = planCapacityRetention({
      policy,
      capacity: { totalBytes: 1_000, freeBytes: 0 },
      artifacts: [
        artifact({
          id: 'attempt',
          bytes: 1_000,
          pins: ['unresolved-invocation'],
        }),
      ],
    });
    expect(pinned).toMatchObject({ status: 'blocked-pins', deficitBytes: 400 });
  });

  test('rejects stale plans and reports retryable partial execution', async () => {
    const artifacts = [
      artifact({ id: 'old-a', bytes: 250 }),
      artifact({ id: 'old-b', bytes: 250, created: 1 }),
    ];
    const plan = planCapacityRetention({
      policy,
      capacity: { totalBytes: 1_000, freeBytes: 100 },
      artifacts,
    });
    expect(
      await executeCapacityRetention({
        plan,
        currentArtifacts: async () => [
          ...artifacts,
          artifact({ id: 'arrived-later', bytes: 1 }),
        ],
        remove: async () => 'removed',
      }),
    ).toMatchObject({ status: 'stale-plan', removedArtifacts: 0 });

    let attempts = 0;
    const partial = await executeCapacityRetention({
      plan,
      currentArtifacts: async () => artifacts,
      async remove() {
        attempts += 1;
        if (attempts === 2) throw new Error('storage unavailable');
        return 'removed';
      },
    });
    expect(partial).toMatchObject({
      status: 'partial',
      removedArtifacts: 1,
      removedBytes: 250,
      failedArtifactId: 'old-b',
      failure: {
        operation: 'remove',
        artifactId: 'old-b',
        observedIdentity: expect.any(String),
        expectedIdentity: expect.any(String),
        cause: 'storage unavailable',
      },
    });
  });

  /**
   * One refused removal used to end the run, and every later generation stayed
   * on the disk: a node held five releases for a project that declared two,
   * because the oldest one could not be removed and the rest were never tried.
   */
  test('a refused removal does not stop the next one, and each refusal is named', async () => {
    const artifacts = [
      artifact({ id: 'refused', bytes: 250 }),
      artifact({ id: 'removable', bytes: 250, created: 1 }),
    ];
    const plan = planCapacityRetention({
      policy,
      capacity: { totalBytes: 1_000, freeBytes: 100 },
      artifacts,
    });
    const tried: string[] = [];
    const result = await executeCapacityRetention({
      plan,
      currentArtifacts: async () =>
        artifacts.filter(
          (candidate) =>
            !tried.includes(candidate.artifactId) || candidate.artifactId === 'refused',
        ),
      async remove(candidate) {
        tried.push(candidate.artifactId);
        if (candidate.artifactId === 'refused') throw new Error('dirty content');
        return 'removed';
      },
    });

    expect(tried).toEqual(['refused', 'removable']);
    expect(result).toMatchObject({
      status: 'partial',
      removedArtifacts: 1,
      failedArtifactId: 'refused',
      refusals: [{ artifactId: 'refused', cause: 'dirty content' }],
    });
  });

  test('repeating the same opaque plan converges after completed deletes', async () => {
    let current = [artifact({ id: 'old-a', bytes: 400 })];
    const plan = planCapacityRetention({
      policy,
      capacity: { totalBytes: 1_000, freeBytes: 100 },
      artifacts: current,
    });
    const execute = () =>
      executeCapacityRetention({
        plan,
        currentArtifacts: async () => current,
        async remove(artifact) {
          current = current.filter(
            (candidate) => candidate.artifactId !== artifact.artifactId,
          );
          return 'removed';
        },
      });
    expect(await execute()).toMatchObject({
      status: 'completed',
      removedArtifacts: 1,
    });
    expect(await execute()).toMatchObject({
      status: 'completed',
      removedArtifacts: 0,
      absentArtifacts: 1,
    });
  });
});

/**
 * The declared ceiling, said out loud.
 *
 * `retainedReleases` was a bound only when nothing went wrong: every failed
 * activation pinned another generation, so a project declaring three could hold
 * eight, and the only way to learn that was to look at the disk. The verdict is
 * a pure function of the plan and the declaration, so it is pinned here rather
 * than inferred from a release run.
 */
describe('the retention verdict states what the ceiling actually did', () => {
  /* Shaped for the schema below, which is what decides whether it is valid. */
  const generation = (sha: string, createdAt: string, pins: string[]): unknown => ({
    artifactId: sha,
    class: 'release',
    bytes: 1,
    digest: createHash('sha256').update(sha).digest('hex'),
    createdAt,
    owner: 'owned',
    lifecycle: 'retained',
    pins,
    action: 'retain',
    reason: 'hard-pin',
  });
  const plan = (items: unknown[]) =>
    CapacityRetentionPlanSchema.parse({
      schema: 'capacity-retention-plan/v1',
      planId: `rgp1_${'0'.repeat(64)}`,
      inventoryDigest: '0'.repeat(64),
      policyDigest: '0'.repeat(64),
      status: 'ready',
      capacity: { totalBytes: 100, freeBytes: 50 },
      targetFreeBytes: 50,
      requiredReclaimBytes: 0,
      plannedReclaimBytes: 0,
      deficitBytes: 0,
      items,
    });
  const items = [
    generation('a'.repeat(40), '2026-08-25T03:00:00.000Z', ['active-release']),
    generation('b'.repeat(40), '2026-08-25T02:00:00.000Z', ['minimum-generation']),
    generation('c'.repeat(40), '2026-08-25T01:00:00.000Z', ['process-binding']),
  ];

  test('holding no more than declared is honoured and names no excess', () => {
    const verdict = resolveRetentionVerdict(declaration(3), plan(items));

    expect(verdict).toEqual({
      declaredGenerations: 3,
      nodeCeiling: null,
      keptGenerations: 3,
      status: 'honoured',
      extraGenerations: [],
    });
  });

  /* Newest first, so "above the line" is a position rather than a judgement. */
  test('every generation above the line carries the pin that holds it', () => {
    const verdict = resolveRetentionVerdict(declaration(1), plan(items));

    expect(verdict.status).toBe('exceeded');
    expect(verdict.extraGenerations.map((entry) => entry.sha)).toEqual([
      'b'.repeat(40),
      'c'.repeat(40),
    ]);
    expect(verdict.extraGenerations[1]?.pins).toEqual(['process-binding']);
  });

  /**
   * After a rollback the serving release is not the newest one, and the generation a pin holds is.
   * Ordered by age alone the verdict named the serving release itself as the excess.
   */
  test('the serving release is never the excess, however old it is', () => {
    const serving = 'a'.repeat(40);
    const held = 'c'.repeat(40);
    const rolledBack = [
      generation(serving, '2026-08-25T01:00:00.000Z', ['active-release']),
      generation(held, '2026-08-25T03:00:00.000Z', ['process-binding']),
    ];

    const verdict = resolveRetentionVerdict(declaration(1), plan(rolledBack));

    expect(verdict.status).toBe('exceeded');
    expect(verdict.extraGenerations).toEqual([
      { sha: held, pins: ['process-binding'], reason: 'hard-pin' },
    ]);
  });

  /** The window is what the declaration asks for; a pin is what holds a generation beyond it. */
  test('a generation inside the window comes before one only a pin holds', () => {
    const window = 'b'.repeat(40);
    const held = 'c'.repeat(40);
    const verdict = resolveRetentionVerdict(
      declaration(2),
      plan([
        generation('a'.repeat(40), '2026-08-25T01:00:00.000Z', ['active-release']),
        generation(held, '2026-08-25T03:00:00.000Z', ['rollback-generation']),
        generation(window, '2026-08-25T02:00:00.000Z', ['minimum-generation']),
      ]),
    );

    expect(verdict.extraGenerations.map((entry) => entry.sha)).toEqual([held]);
  });

  /**
   * The plan said `delete`, the removal refused, and the generation is still on
   * the disk — judged by the plan alone the bound read `honoured` over a node
   * holding more than it declared.
   */
  test('a generation whose removal was refused is kept, with the refusal as its reason', () => {
    const planned = plan([
      ...items,
      {
        artifactId: 'd'.repeat(40),
        class: 'release',
        bytes: 1,
        digest: createHash('sha256').update('d'.repeat(40)).digest('hex'),
        createdAt: '2026-08-25T00:00:00.000Z',
        owner: 'owned',
        lifecycle: 'eligible',
        pins: [],
        action: 'delete',
        reason: 'expired-generation',
      },
    ]);
    expect(resolveRetentionVerdict(declaration(3), planned).status).toBe('honoured');

    const verdict = resolveRetentionVerdict(declaration(3), planned, {
      refusals: [{ artifactId: 'd'.repeat(40), cause: 'dirty content' }],
    });

    expect(verdict).toMatchObject({ keptGenerations: 4, status: 'exceeded' });
    expect(verdict.extraGenerations).toEqual([
      { sha: 'd'.repeat(40), pins: [], reason: 'removal-refused: dirty content' },
    ]);
  });

  /**
   * `retention/v1` raises the floor to active plus its rollback generations,
   * and the ceiling is the larger of the two numbers — otherwise declaring a
   * rollback floor would make the verdict call its own policy an excess.
   */
  test('a declared rollback floor raises the ceiling rather than breaking it', () => {
    const verdict = resolveRetentionVerdict(
      declaration(1, { ...policy, rollbackGenerations: 2 }),
      plan(items),
    );

    expect(verdict.declaredGenerations).toBe(3);
    expect(verdict.status).toBe('honoured');
  });
});
