import { overranCommandBound } from '../../../src/command-error.ts';
import { isRetryableGhFailure } from '../foreign-text/gh.ts';

/** What one `gh` call answered: its exit status and both streams as text. */
export interface GhAnswer {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Attempts of one idempotent `gh` call, and the step of the linear backoff between them. */
export const GH_IDEMPOTENT_ATTEMPTS = 3;
export const GH_IDEMPOTENT_BACKOFF_MS = 1_000;

/**
 * The one loop that asks an idempotent `gh` call again (a read, a download that overwrites,
 * setting a state the caller already wants).
 *
 * A call is asked again after a transient HTTP status or a transport failure
 * (`isRetryableGhFailure`) and after a call that outlived its own deadline, since a forge that
 * did not answer in time is the same forge that did not answer. Every other failure, and the last
 * one, is the caller's as it was: an answer is returned, a thrown failure is thrown. `onRetry`
 * hears why each repeat is made, before the pause. `alsoRetry` names an answer the caller's own
 * situation makes worth asking again (a run that a dispatch has not made readable yet).
 */
export async function askIdempotentGh<Answer extends GhAnswer>(input: {
  ask: (attempt: number) => Promise<Answer>;
  attempts?: number;
  backoffMs?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  onRetry?: (next: { attempt: number; attempts: number; reason: string }) => void;
  alsoRetry?: (answer: Answer) => boolean;
}): Promise<Answer> {
  const attempts = input.attempts ?? GH_IDEMPOTENT_ATTEMPTS;
  if (!Number.isSafeInteger(attempts) || attempts < 1)
    throw new Error('gh query attempts must be a positive integer');
  const backoffMs = input.backoffMs ?? GH_IDEMPOTENT_BACKOFF_MS;
  if (!Number.isFinite(backoffMs) || backoffMs < 0)
    throw new Error('gh query backoffMs must be a non-negative finite number');
  const sleep = input.sleep ?? ((milliseconds: number) => Bun.sleep(milliseconds));
  for (let attempt = 1; ; attempt += 1) {
    let answer: Answer;
    try {
      answer = await input.ask(attempt);
    } catch (cause) {
      if (!overranCommandBound(cause, 'timeout') || attempt >= attempts) throw cause;
      input.onRetry?.({
        attempt: attempt + 1,
        attempts,
        reason: 'it did not answer in time',
      });
      await sleep(Math.floor(backoffMs * attempt));
      continue;
    }
    if (answer.exitCode === 0 || attempt >= attempts) return answer;
    if (
      !isRetryableGhFailure(`${answer.stdout}\n${answer.stderr}`) &&
      input.alsoRetry?.(answer) !== true
    )
      return answer;
    input.onRetry?.({
      attempt: attempt + 1,
      attempts,
      reason: (answer.stderr || answer.stdout).split('\n')[0] ?? '',
    });
    await sleep(Math.floor(backoffMs * attempt));
  }
}
