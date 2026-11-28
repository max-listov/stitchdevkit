import type { RunWorkloadExit, RunWorkloadFailure } from './contract.ts';

import { describeRunWorkloadFailure } from './errors.ts';

export function failedRunWorkloadOutcome(error: unknown): RunWorkloadExit {
  const message = error instanceof Error ? error.message : String(error);
  return {
    exitCode: null,
    signal: null,
    reason: message,
    failures: [{ source: 'monitor', message, detail: describeRunWorkloadFailure(error) }],
  };
}

/** Join the monitor without losing the payload outcome or letting a rejected monitor skip the receipt. */
export async function settleRunWorkloadOutcome(
  payload: () => Promise<{ exitCode: number | null; signal: string | null }>,
  monitor: Promise<void>,
  finish: () => void,
): Promise<RunWorkloadExit> {
  const failures: RunWorkloadFailure[] = [];
  const record = (source: RunWorkloadFailure['source'], error: unknown) => {
    failures.push({
      source,
      message: error instanceof Error ? error.message : String(error),
      detail: describeRunWorkloadFailure(error),
    });
  };
  // Attach immediately: a monitor can reject before the payload completes.
  const observed = monitor.catch((error: unknown) => ({ error }));
  let outcome: RunWorkloadExit = { exitCode: null, signal: null, reason: null };
  try {
    const result = await payload();
    outcome = { exitCode: result.exitCode, signal: result.signal, reason: null };
  } catch (error) {
    record('payload', error);
  } finally {
    finish();
    const result = await observed;
    if (result) record('monitor', result.error);
  }
  return failures.length === 0
    ? outcome
    : { ...outcome, reason: failures[0]?.message ?? null, failures };
}

/**
 * The process exit code of a recorded outcome. A payload that ended cleanly reports its own
 * code, with a signal death (no code) as 1; any recorded reason makes the exit nonzero even
 * when the payload's code was 0, so a monitor failure cannot be reported as success.
 */
export function guardExitCode(outcome: RunWorkloadExit): number {
  return outcome.reason === null ? (outcome.exitCode ?? 1) : outcome.exitCode || 1;
}
