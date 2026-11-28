import type { DatabaseMaintenanceEvidence } from '../engine/database-evidence-schema.ts';
import type { PrepareCacheEvidence } from '../engine/prepare-cache-evidence.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import type {
  ReleaseCommandResult,
  ReleaseOrchestrationTiming,
} from './result-schema.ts';

/**
 * Hard limits, by the profile of the release and by how much of the monorepo the plan rebuilds.
 *
 * A selective plan touches one component and gets the tighter budget; a full
 * plan rebuilds everything and gets the wider one.
 */
export const RELEASE_SLO_PROFILE_MS = {
  'warm-cached-release': { selective: 60_000, full: 180_000 },
  'cold-prepare-build': { selective: 300_000, full: 420_000 },
  'prepared-activation': { selective: 60_000, full: 120_000 },
  mixed: { selective: 120_000, full: 240_000 },
};

/**
 * Judge one finished release against its budget.
 *
 * Reported, not thrown: by the time the duration is known the release is
 * already live and verified, and failing the command afterwards would turn a
 * good release into a red build. A breach is a performance regression, and it
 * has to appear in the result rather than dissolve into "that is how long CI
 * takes".
 */
/**
 * Why the install ran, read off the decision the cache already recorded.
 *
 * Two of the decisions are a measurement saying the cache is not worth having
 * on this machine, and that is a standing condition rather than an event: the
 * install is the steady state and every later release pays it too.
 */
/**
 * The cache decision, its cost, and the comparison that produced it, in one
 * line.
 *
 * `skipped` named the outcome and hid the price: a reader saw "skipped" and
 * completed it as "cost nothing", while the measurement behind the refusal took
 * eleven seconds — nine percent of the stage. A consumer read that line across
 * four releases as a zero. The word is `declined` because the work was done and
 * its result was not used, and both sides of the comparison stand next to it,
 * because eleven seconds alone looks like waste and eleven against ten and a
 * half looks like the correct call it is.
 */
export function describePrepareCacheDecision(
  cache: NonNullable<ReleaseCommandResult['prepareCache']>,
): string {
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const spent = cache.operations.reduce(
    (sum, operation) => sum + operation.durationMs,
    0,
  );
  const declined =
    cache.decision === 'skipped-known-negative' ||
    cache.decision === 'skipped-budget-exceeded';
  const verdict = declined ? 'declined' : cache.decision;
  const comparison =
    declined && cache.coldPreparationDurationMs !== null
      ? ` (publication ${seconds(spent)} vs install ${seconds(cache.coldPreparationDurationMs)})`
      : '';
  const breakdown = cache.operations
    .map((operation) => `${operation.id}=${seconds(operation.durationMs)}`)
    .join(' · ');
  return `  prepare-cache ${cache.id}=${verdict} ${seconds(spent)}${comparison} · ${breakdown}`;
}

export function coldPrepareReason(
  decision: PrepareCacheEvidence['decision'] | null | undefined,
): NonNullable<ReleaseCommandResult['slo']>['coldPrepareReason'] {
  if (decision === 'skipped-below-threshold') return 'preparation-too-cheap-to-cache';
  if (decision === 'skipped-known-negative' || decision === 'skipped-budget-exceeded') {
    return 'cache-not-worth-publishing';
  }
  return 'no-cache-for-this-key';
}

export function releaseSloVerdict(input: {
  kind: ComponentReleasePlan['kind'];
  durationMs: number;
  coldPrepare?: boolean | null;
  prepareDecision?: PrepareCacheEvidence['decision'] | null;
  coldPreparationDurationMs?: number;
  buildCaches: Array<{ id: string; hit: boolean }>;
  preparedCandidate?: boolean;
  /** Reused build with fresh sealing is mixed work, not a prepared activation. */
  preparedBuild?: boolean;
  transport?: ReleaseCommandResult['transport'];
  /** Measured data work of a maintenance window (`maintenanceDataMs`); absent without a window. */
  maintenanceDataMs?: number;
}): ReleaseCommandResult['slo'] {
  if (input.kind === 'no-op') return null;
  const budget = input.kind === 'full' ? 'full' : 'selective';
  const cacheHits = input.buildCaches;
  const hasHit = cacheHits.some((cache) => cache.hit);
  const hasMiss = cacheHits.some((cache) => !cache.hit);
  const profile = input.preparedCandidate
    ? 'prepared-activation'
    : input.preparedBuild
      ? 'mixed'
      : hasHit && hasMiss
        ? 'mixed'
        : input.coldPrepare === true || hasMiss
          ? 'cold-prepare-build'
          : cacheHits.length > 0 && cacheHits.every((cache) => cache.hit)
            ? 'warm-cached-release'
            : 'mixed';
  const dataMs = Math.max(0, Math.round(input.maintenanceDataMs ?? 0));
  const limitMs = RELEASE_SLO_PROFILE_MS[profile][budget] + dataMs;
  const breached = input.durationMs > limitMs;
  const reason =
    input.coldPrepare === true ? coldPrepareReason(input.prepareDecision) : null;
  return {
    budget,
    profile,
    transport: input.transport ?? 'direct',
    limitMs,
    durationMs: input.durationMs,
    breached,
    ...(dataMs > 0 ? { maintenanceDataMs: dataMs } : {}),
    coldPrepareReason: reason,
    explainedByColdPrepare:
      breached &&
      input.coldPrepare === true &&
      reason !== 'cache-not-worth-publishing' &&
      input.durationMs - (input.coldPreparationDurationMs ?? 0) <= limitMs,
    breachReason: breached
      ? profile === 'cold-prepare-build'
        ? 'cold-path-over-budget'
        : 'performance-regression'
      : null,
  };
}

export function unattributedOrchestrationIntervals(input: {
  startedAt: Date;
  finishedAt: Date;
  orchestration: ReleaseOrchestrationTiming[];
}): Array<{ startedAt: string; finishedAt: string; durationMs: number }> {
  const intervals = input.orchestration
    .map((timing) => ({
      start: new Date(timing.startedAt).getTime(),
      end: new Date(timing.finishedAt).getTime(),
    }))
    .sort((left, right) => left.start - right.start);
  const intervalsWithoutAttribution: Array<{
    startedAt: string;
    finishedAt: string;
    durationMs: number;
  }> = [];
  let cursor = input.startedAt.getTime();
  for (const interval of intervals) {
    if (interval.start > cursor) {
      intervalsWithoutAttribution.push({
        startedAt: new Date(cursor).toISOString(),
        finishedAt: new Date(interval.start).toISOString(),
        durationMs: interval.start - cursor,
      });
    }
    cursor = Math.max(cursor, interval.end);
  }
  const finishedAt = input.finishedAt.getTime();
  if (finishedAt > cursor) {
    intervalsWithoutAttribution.push({
      startedAt: new Date(cursor).toISOString(),
      finishedAt: input.finishedAt.toISOString(),
      durationMs: finishedAt - cursor,
    });
  }
  return intervalsWithoutAttribution;
}

/**
 * The verdict, and — when the loose budget is not a one-off — why it is loose.
 *
 * A cold profile normally describes an event: the lockfile moved, this release
 * paid for it, the next one will not. When the cache cannot be published at all
 * the same words describe a standing condition, and reading them as an event is
 * how a node stays on the 420s budget for weeks while nobody notices it is
 * never held to the 180s one.
 */
export function describeReleaseSlo(
  slo: NonNullable<ReleaseCommandResult['slo']>,
): string {
  const data = slo.maintenanceDataMs ?? 0;
  const budget =
    data > 0
      ? `${(slo.limitMs / 1000).toFixed(0)}s budget (${((slo.limitMs - data) / 1000).toFixed(0)}s ${slo.profile}/${slo.budget} + ${(data / 1000).toFixed(1)}s of the maintenance window's data work)`
      : `${(slo.limitMs / 1000).toFixed(0)}s ${slo.profile}/${slo.budget} budget`;
  const permanent =
    slo.coldPrepareReason === 'cache-not-worth-publishing'
      ? ' · cold on every release: publishing the prepare cache costs more here than the install it saves'
      : '';
  return slo.breached
    ? `  ⚠ SLO       ${(slo.durationMs / 1000).toFixed(1)}s over the ${budget} — ${slo.breachReason === 'cold-path-over-budget' ? 'cold path exceeded its own ceiling' : 'performance regression'}${permanent}`
    : `  slo         within the ${budget}${permanent}`;
}

/**
 * The data work of a maintenance window that this attempt did, as the window's record measured it:
 * the backup and its proof by their own start and end, and the migrations from their start to the
 * mark that they ran. `since` is when the attempt began on the node's clock, the clock the record
 * is written by: the work of an earlier attempt or release of the same SHA — a window recovered
 * before its migration, a resumed one, one that exited — is not this attempt's. A record written
 * before steps were timed measures none of it, and the budget stays the cold path's.
 */
export function maintenanceDataMs(
  operations:
    | readonly DatabaseMaintenanceEvidence['operations'][number][]
    | null
    | undefined,
  since: string | null,
): number {
  if (!operations || since === null) return 0;
  const at = (value: string | undefined) => (value ? Date.parse(value) : Number.NaN);
  const from = Date.parse(since);
  const window = operations.filter((one) => at(one.startedAt ?? one.observedAt) >= from);
  const spans = window
    .filter((one) => one.id === 'backup' || one.id === 'verify-backup')
    .map((one) => at(one.observedAt) - at(one.startedAt));
  const started = window.find((one) => one.id === 'migration-start');
  const migrated = window.find((one) => one.id === 'migrated');
  if (started && migrated) spans.push(at(migrated.observedAt) - at(started.observedAt));
  return spans
    .filter((span) => Number.isFinite(span) && span > 0)
    .reduce((a, b) => a + b, 0);
}

/** The data work of the window an attempt ran, from its receipt: since its first stage began. */
export function attemptMaintenanceDataMs(receipt: {
  database: {
    maintenance?: { operations: DatabaseMaintenanceEvidence['operations'] } | null;
  };
  stages: readonly { startedAt: string }[];
}): number {
  return maintenanceDataMs(
    receipt.database.maintenance?.operations,
    receipt.stages[0]?.startedAt ?? null,
  );
}
