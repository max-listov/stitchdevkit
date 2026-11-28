import { describe, expect, test } from 'bun:test';
import type { DatabaseMaintenanceEvidence } from '../src/engine/database-evidence-schema.ts';
import { PrepareCacheEvidenceSchema } from '../src/engine/prepare-cache-evidence.ts';
import {
  attemptMaintenanceDataMs,
  describePrepareCacheDecision,
  describeReleaseSlo,
  maintenanceDataMs,
  RELEASE_SLO_PROFILE_MS,
  releaseSloVerdict,
} from '../src/release/slo.ts';

describe('release SLO contract', () => {
  test.each([null, 'skipped-below-threshold', 'cold-miss'])(
    'recurring gates are not forgiven by cold install: %s',
    (prepareDecision) => {
      expect(
        releaseSloVerdict({
          kind: 'full',
          buildCaches: [{ id: 'build', hit: true }],
          durationMs: 487_000,
          coldPrepare: true,
          prepareDecision,
          coldPreparationDurationMs: 12_700,
        }),
      ).toMatchObject({ breached: true, explainedByColdPrepare: false });
      expect(
        releaseSloVerdict({
          kind: 'full',
          buildCaches: [{ id: 'build', hit: true }],
          durationMs: 427_000,
          coldPrepare: true,
          prepareDecision,
          coldPreparationDurationMs: 12_700,
        }),
      ).toMatchObject({ breached: true, explainedByColdPrepare: true });
      expect(
        releaseSloVerdict({
          kind: 'full',
          buildCaches: [{ id: 'build', hit: true }],
          durationMs: 427_000,
          coldPrepare: true,
          prepareDecision,
        }),
      ).toMatchObject({ explainedByColdPrepare: false });
    },
  );
  /*
   * Reported rather than thrown: once the duration is known the release is live
   * and verified, and failing then would turn a good release into a red build.
   */
  test('judges a finished release against the budget its plan earns', () => {
    expect(
      releaseSloVerdict({
        kind: 'selective',
        durationMs: RELEASE_SLO_PROFILE_MS['warm-cached-release'].selective,
        buildCaches: [{ id: 'build', hit: true }],
      }),
    ).toEqual({
      budget: 'selective',
      profile: 'warm-cached-release',
      transport: 'direct',
      limitMs: RELEASE_SLO_PROFILE_MS['warm-cached-release'].selective,
      durationMs: RELEASE_SLO_PROFILE_MS['warm-cached-release'].selective,
      breached: false,
      coldPrepareReason: null,
      explainedByColdPrepare: false,
      breachReason: null,
    });
    expect(
      releaseSloVerdict({
        kind: 'full',
        durationMs: RELEASE_SLO_PROFILE_MS['warm-cached-release'].full + 1,
        buildCaches: [{ id: 'build', hit: true }],
      }),
    ).toMatchObject({ budget: 'full', breached: true });
  });

  /* Nothing was released, so there is no duration to praise or blame. */
  test('has no verdict for a no-op', () => {
    expect(
      releaseSloVerdict({
        kind: 'no-op',
        durationMs: 1,
        buildCaches: [{ id: 'build', hit: true }],
      }),
    ).toBeNull();
  });

  /*
   * A suite upgrade pays one cold install and structurally cannot fit the
   * budget; the breach stays a breach, but it is named as the one-off cost
   * it is. A warm release over budget gets no such excuse — and neither
   * does a cold one whose excess is not the prepare.
   */
  test('names a breach explained entirely by a cold prepare', () => {
    const full = RELEASE_SLO_PROFILE_MS['cold-prepare-build'].full;
    expect(
      releaseSloVerdict({
        kind: 'full',
        buildCaches: [{ id: 'build', hit: true }],
        durationMs: full + 100_000,
        coldPrepare: true,
        coldPreparationDurationMs: 150_000,
      }),
    ).toMatchObject({
      breached: true,
      profile: 'cold-prepare-build',
      breachReason: 'cold-path-over-budget',
    });
    expect(
      releaseSloVerdict({
        kind: 'full',
        buildCaches: [{ id: 'build', hit: true }],
        durationMs: full + 100_000,
        coldPrepare: false,
        coldPreparationDurationMs: 150_000,
      }),
    ).toMatchObject({
      breached: true,
      profile: 'warm-cached-release',
      breachReason: 'performance-regression',
    });
    expect(
      releaseSloVerdict({
        kind: 'full',
        buildCaches: [{ id: 'build', hit: true }],
        durationMs: full + 100_000,
        coldPrepare: true,
        coldPreparationDurationMs: 50_000,
      }),
    ).toMatchObject({ breached: true, profile: 'cold-prepare-build' });
  });

  test('selects budgets from measured execution evidence', () => {
    expect(
      releaseSloVerdict({
        kind: 'full',
        durationMs: 126_000,
        preparedBuild: true,
        preparedCandidate: false,
        coldPrepare: false,
        buildCaches: [{ id: 'retained-build', hit: false }],
      }),
    ).toMatchObject({ profile: 'mixed', limitMs: 240_000, breached: false });
    expect(
      releaseSloVerdict({
        kind: 'full',
        buildCaches: [{ id: 'build', hit: true }],
        durationMs: 126_000,
        preparedBuild: true,
        preparedCandidate: true,
      }),
    ).toMatchObject({ profile: 'prepared-activation', limitMs: 120_000, breached: true });
    expect(
      releaseSloVerdict({
        kind: 'selective',
        durationMs: 1,
        buildCaches: [
          { id: 'a', hit: true },
          { id: 'b', hit: false },
        ],
      }),
    ).toMatchObject({ profile: 'mixed' });
    expect(
      releaseSloVerdict({
        kind: 'full',
        durationMs: 1,
        preparedCandidate: true,
        buildCaches: [{ id: 'build', hit: true }],
      }),
    ).toMatchObject({ profile: 'prepared-activation' });
    expect(
      releaseSloVerdict({ kind: 'full', durationMs: 1, buildCaches: [] }),
    ).toMatchObject({ profile: 'mixed' });
  });

  /*
   * `cold-prepare-build` was reached by a boolean, so a node whose cache cannot
   * be published read exactly like a node meeting a new lockfile for the first
   * time. One is an event the next release will not repeat; the other is the
   * steady state, and reading it as an event is how a node stays on the loose
   * budget indefinitely while nobody notices it is never held to the warm one.
   */
  test('separates a cold path that happened once from one that happens always', () => {
    const transient = releaseSloVerdict({
      kind: 'full',
      buildCaches: [{ id: 'build', hit: true }],
      durationMs: RELEASE_SLO_PROFILE_MS['cold-prepare-build'].full + 1_000,
      coldPrepare: true,
      prepareDecision: 'cold-miss',
      coldPreparationDurationMs: 300_000,
    });
    const permanent = releaseSloVerdict({
      kind: 'full',
      buildCaches: [{ id: 'build', hit: true }],
      durationMs: RELEASE_SLO_PROFILE_MS['cold-prepare-build'].full + 1_000,
      coldPrepare: true,
      prepareDecision: 'skipped-known-negative',
      coldPreparationDurationMs: 300_000,
    });
    if (!transient || !permanent)
      throw new Error('a released plan always earns a verdict');
    expect(transient.coldPrepareReason).toBe('no-cache-for-this-key');
    expect(permanent.coldPrepareReason).toBe('cache-not-worth-publishing');

    /* The excuse is for a cost paid once, so a standing cost never earns it. */
    expect(transient.explainedByColdPrepare).toBeTrue();
    expect(permanent.explainedByColdPrepare).toBeFalse();
    expect(describeReleaseSlo(permanent)).toContain('cold on every release');
    expect(describeReleaseSlo(transient)).not.toContain('cold on every release');
  });

  test('names a preparation too cheap to be worth caching as itself', () => {
    expect(
      releaseSloVerdict({
        kind: 'selective',
        buildCaches: [{ id: 'build', hit: true }],
        durationMs: 1,
        coldPrepare: true,
        prepareDecision: 'skipped-below-threshold',
      }),
    ).toMatchObject({ coldPrepareReason: 'preparation-too-cheap-to-cache' });
  });

  test('says nothing about a cold path on a release that had none', () => {
    expect(
      releaseSloVerdict({
        kind: 'selective',
        durationMs: 1,
        coldPrepare: false,
        buildCaches: [{ id: 'build', hit: true }],
      }),
    ).toMatchObject({ coldPrepareReason: null });
  });
});

/*
 * `skipped` named the outcome and hid the price: a reader saw it and completed
 * the sentence as "cost nothing", while the measurement behind the refusal took
 * eleven seconds — nine percent of the stage. A consumer read that line across
 * four releases as a zero.
 */
describe('the cache decision carries its price', () => {
  /* Built through the schema, so the fixture cannot drift from the shape. */
  const cache = (decision: string) =>
    PrepareCacheEvidenceSchema.parse({
      id: 'dependencies-and-prisma',
      decision,
      key: 'a'.repeat(64),
      coldPreparationDurationMs: 10_392,
      knownCacheCostMs: null,
      hit: false,
      operations: [{ id: 'publication', durationMs: 11_242 }],
    });

  test('a refusal says it was declined, what it cost and against what', () => {
    const line = describePrepareCacheDecision(cache('skipped-budget-exceeded'));
    expect(line).toContain('=declined');
    expect(line).toContain('11.2s');
    expect(line).toContain('(publication 11.2s vs install 10.4s)');
    expect(line).not.toContain('skipped-budget-exceeded');
  });

  test('a decision that is not a refusal keeps its own name and gains no comparison', () => {
    const line = describePrepareCacheDecision(cache('published'));
    expect(line).toContain('=published');
    expect(line).not.toContain('vs install');
  });
});

/*
 * A release with a maintenance window was judged by the budget of a cold release and warned on
 * every one: 635.6 s against 420. Its window's data work — the backup, its proof, the migrations —
 * grows with the database, not with the engine, so it is measured and added to the budget; the
 * engine's own time in the window is not, and a release whose engine overran still warns.
 */
describe('a release with a maintenance window', () => {
  const operations: DatabaseMaintenanceEvidence['operations'] = [
    {
      id: 'enter',
      observedAt: '2026-11-12T07:28:13.000Z',
      startedAt: '2026-11-12T07:28:12.500Z',
    },
    {
      id: 'backup',
      observedAt: '2026-11-12T07:30:11.000Z',
      startedAt: '2026-11-12T07:29:14.000Z',
    },
    {
      id: 'verify-backup',
      observedAt: '2026-11-12T07:32:37.000Z',
      startedAt: '2026-11-12T07:30:11.000Z',
    },
    { id: 'migration-start', observedAt: '2026-11-12T07:33:19.000Z' },
    { id: 'migrated', observedAt: '2026-11-12T07:33:24.800Z' },
  ];

  /* The attempt began on the node at 07:28:00, by the clock the record is written with. */
  const attemptStartedAt = '2026-11-12T07:28:00.000Z';

  test('its data work is measured from the record of the window, for the attempt that did it', () => {
    expect(maintenanceDataMs(operations, attemptStartedAt)).toBe(
      57_000 + 146_000 + 5_800,
    );
    /* A record written before steps were timed measures nothing, and nothing is added. */
    expect(
      maintenanceDataMs(
        operations.map(({ startedAt: _, ...rest }) => rest).slice(0, 3),
        attemptStartedAt,
      ),
    ).toBe(0);
    expect(maintenanceDataMs(null, attemptStartedAt)).toBe(0);
    /* A window recovered before its migration in an earlier attempt is not this attempt's work. */
    expect(
      maintenanceDataMs(
        [
          {
            id: 'backup',
            observedAt: '2026-11-12T07:20:11.000Z',
            startedAt: '2026-11-12T07:19:14.000Z',
          },
          { id: 'recover-before-mutation', observedAt: '2026-11-12T07:21:00.000Z' },
          ...operations,
        ],
        attemptStartedAt,
      ),
    ).toBe(57_000 + 146_000 + 5_800);
    /* A later attempt of the same SHA that found the window exited did no data work of it. */
    expect(maintenanceDataMs(operations, '2026-11-12T08:00:00.000Z')).toBe(0);
    /* The attempt's own: its window's operations since its first stage began, read from its receipt. */
    const receipt = (firstStage: string | null) => ({
      database: { maintenance: { operations } },
      stages: firstStage === null ? [] : [{ startedAt: firstStage }],
    });
    expect(attemptMaintenanceDataMs(receipt(attemptStartedAt))).toBe(
      57_000 + 146_000 + 5_800,
    );
    expect(attemptMaintenanceDataMs(receipt('2026-11-12T08:00:00.000Z'))).toBe(0);
    expect(attemptMaintenanceDataMs(receipt(null))).toBe(0);
    expect(attemptMaintenanceDataMs({ database: {}, stages: [] })).toBe(0);
  });

  test('its budget carries the data work, and the engine overrunning inside the window still warns', () => {
    const data = maintenanceDataMs(operations, attemptStartedAt);
    const within = releaseSloVerdict({
      kind: 'full',
      durationMs: 600_000,
      coldPrepare: true,
      buildCaches: [],
      maintenanceDataMs: data,
    });
    expect(within).toMatchObject({
      breached: false,
      limitMs: 420_000 + data,
      maintenanceDataMs: data,
    });
    expect(describeReleaseSlo(within ?? never())).toBe(
      "  slo         within the 629s budget (420s cold-prepare-build/full + 208.8s of the maintenance window's data work)",
    );
    /* 635.6 s with 208.8 s of data work is 426.8 s of the engine's own: a real overrun, said. */
    const over = releaseSloVerdict({
      kind: 'full',
      durationMs: 635_600 + 1_000,
      coldPrepare: true,
      buildCaches: [],
      maintenanceDataMs: data,
    });
    expect(over?.breached).toBe(true);
  });
});

function never(): never {
  throw new Error('a verdict was expected');
}
