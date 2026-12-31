import { z } from 'zod';
import { CodedError } from '../../../../src/coded-error.ts';
import { causeTree } from '../../terminal/cause-tree.ts';

/**
 * Every reason a run, its admission or its workload guard stops that this package names
 * itself. The code is what a receipt and the launch result report as the reason; the message
 * is `<code>` or `<code>: <detail>` and carries the operator prose.
 */
export const RunWorkloadErrorCodeSchema = z.enum([
  'run-admission-cache-filesystem-mismatch',
  'run-admission-cache-root-invalid',
  'run-admission-disk-overflow',
  'run-admission-disk-root-changed',
  'run-admission-disk-root-invalid',
  'run-admission-lifetime-unverifiable',
  'run-admission-memory-overflow',
  'run-admission-owner-unverifiable',
  'run-admission-resource-scope-required',
  'run-admissions-migration-required',
  'run-admissions-unreadable',
  'run-waiter-unverifiable',
  'run-out-of-turn-unreadable',
  'run-short-place-unreadable',
  'run-batch-not-open',
  'run-batch-of-another-lead',
  'run-batches-unreadable',
  'run-describe-started',
  'run-describe-steps-fixed',
  'run-describe-target-ambiguous',
  'run-describe-target-not-found',
  'run-describe-unsupported',
  'run-raise-source-required',
  'run-raise-target-ambiguous',
  'run-raise-target-not-found',
  'run-raise-term-invalid',
  'run-raises-unreadable',
  'run-resource-lock-unreadable',
  'run-waiters-unreadable',
  'run-node-profile-unreadable',
  'run-workload-cache-maintenance-install-conflict',
  'run-workload-cancelled',
  'run-workload-cleanup-failed',
  'run-workload-cleanup-unverified',
  'run-workload-deadline-exceeded',
  'run-workload-guard-argument-invalid',
  'run-workload-guard-identity-mismatch',
  'run-workload-headroom-unreadable',
  'run-workload-oom-priority-unavailable',
  'run-workload-launch-argument-invalid',
  'run-workload-launch-fenced',
  'run-workload-launch-unbounded',
  'run-workload-manager-unavailable',
  'run-workload-outcome-unavailable',
  'run-workload-refusal-unavailable',
  'run-workload-request-budget-exceeded',
  'run-workload-scope-identity-changed',
  'run-workload-scope-transition',
  'run-workload-scope-unreadable',
  'run-workload-scratch-exceeded',
  'run-workload-stdin-budget-exceeded',
  'run-workload-supervisor-ended',
  'run-workload-supervisor-unavailable',
  'run-workload-unsupported',
]);
export type RunWorkloadErrorCode = z.infer<typeof RunWorkloadErrorCodeSchema>;

const runWorkloadMessage = (code: RunWorkloadErrorCode, detail: string | undefined) =>
  detail === undefined ? code : `${code}: ${detail}`;

/** A run, admission or workload guard that stopped for a named reason; callers branch on `code`. */
export class RunWorkloadError extends CodedError<RunWorkloadErrorCode> {
  constructor(code: RunWorkloadErrorCode, detail?: string, options?: ErrorOptions) {
    super(code, runWorkloadMessage(code, detail), options);
  }
}

/** The workload ended and giving back its resources failed too: every failure is a member. */
export class RunWorkloadCleanupFailed extends AggregateError {
  readonly code = 'run-workload-cleanup-failed';

  constructor(failures: unknown[]) {
    super(failures, 'run-workload-cleanup-failed');
    this.name = 'RunWorkloadCleanupFailed';
  }
}

/** The code a failure carries, or `null` for an error this package did not name. */
export function runWorkloadFailureCode(error: unknown): RunWorkloadErrorCode | null {
  return error instanceof RunWorkloadError || error instanceof RunWorkloadCleanupFailed
    ? error.code
    : null;
}

/** Preserve local domain reason, native code and nested cleanup causes in a process receipt. */
export function describeRunWorkloadFailure(error: unknown): string {
  return [...causeTree(error)]
    .map((failure) => {
      if (!(failure instanceof Error)) return String(failure);
      // A named failure already opens its message with its code.
      if (runWorkloadFailureCode(failure) !== null) return failure.message;
      return 'code' in failure && typeof failure.code === 'string'
        ? `${failure.message} [${failure.code}]`
        : failure.message;
    })
    .join('\n');
}
