import {
  describeRunScopeStop,
  type RunEnvelopeManager,
  type RunScopeStop,
  stopRunEnvelopeScope,
} from '../run/envelope-stop.ts';

/** The scope a run lives in, as far as stopping it is concerned. */
export interface RunScope {
  unit: string;
  manager: RunEnvelopeManager;
}

export const combineFailure = (first: unknown, second: unknown, detail: string) =>
  new AggregateError(
    [first, second],
    `${first instanceof Error ? first.message : String(first)}\n${detail}: ${second instanceof Error ? second.message : String(second)}`,
    { cause: first },
  );

/**
 * Run `action`, then stop the scope it ran in, whatever the action did.
 *
 * A scope is transient and ends when its last process leaves, so a run that
 * ends cleanly needs nothing — and a run that leaves a process behind keeps its
 * scope, its memory limit and its place among `concurrentRuns` for as long as
 * that process lives. Measured: eight such scopes lived two to three days on a
 * shared node, each holding an orphaned process supervisor. Stopping the unit by
 * name on every outcome is the same rule as removing the scratch directory on
 * every outcome, applied to the thing that scratch's processes live in.
 *
 * The action's own failure is the one that matters and is never replaced by the
 * teardown's; when both fail both travel, as `withRunScratch` does. A scope that
 * cannot be stopped fails a run that passed, because a green run that keeps a
 * scope alive is the leak this exists to end. A unit that is already gone is the
 * ordinary answer for a run that ended on its own and is not a failure.
 */
export async function stopRunScopeAfter<T>(
  scope: RunScope | null,
  action: () => Promise<T>,
  stop: (scope: RunScope) => Promise<RunScopeStop> = stopRunEnvelopeScope,
): Promise<T> {
  if (scope === null) return action();
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await action() };
  } catch (error) {
    outcome = { ok: false, error };
  }
  const stopped = await stop(scope).catch(
    (cause: unknown): RunScopeStop => ({
      status: 'unstoppable',
      unit: scope.unit,
      detail: cause instanceof Error ? cause.message : String(cause),
    }),
  );
  if (stopped.status !== 'unstoppable') {
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }
  const teardown = new Error(describeRunScopeStop(stopped));
  if (outcome.ok) throw teardown;
  /*
   * The message carries both, the run's own failure first: a reader of the refusal sees only the
   * message, and a release once refused with this heading alone while the run's failure named the
   * kernel killing a compiler for memory.
   */
  throw combineFailure(
    outcome.error,
    teardown,
    'The run failed and its scope could not be stopped',
  );
}
