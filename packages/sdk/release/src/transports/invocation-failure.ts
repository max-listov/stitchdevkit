import type { ReleaseStage } from '../engine/schema-core.ts';
import type { FailedReleaseOutcome } from './failed-outcome.ts';

type ReleaseLaunchState = 'launcher-not-invoked' | 'ambiguous';

/**
 * Operator-side knowledge about the launch boundary. This is not a production
 * verdict: only a correlated production attempt can provide one.
 */
export class ReleaseInvocationFailure extends Error {
  readonly launchState: ReleaseLaunchState;
  override readonly cause: unknown;

  constructor(
    launchState: ReleaseLaunchState,
    cause: unknown,
    readonly outcome?: FailedReleaseOutcome,
    readonly origin?: { invocationId: string; sha: string; stage?: ReleaseStage },
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'ReleaseInvocationFailure';
    this.launchState = launchState;
    this.cause = cause;
  }

  /** Only this invocation's terminal attempt can name a failed source. */
  sourceShaFor(invocationId: string): string | null {
    const attempt = this.outcome?.attempt;
    return attempt?.status === 'failed' && attempt.invocationId === invocationId
      ? attempt.sha
      : null;
  }
}
