import { withNodeStateLock } from '../node/state-lock.ts';

/**
 * The read, decide and write of every run admission and of the line for it is one step under this
 * lock: the holders and the waiters are judged together, so neither changes between the two reads.
 */
export async function withAdmissionLock<T>(
  input: { stateRoot: string; signal?: AbortSignal; waitMs?: number },
  action: () => Promise<T>,
): Promise<T> {
  return withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: 'run-admissions',
      ...(input.waitMs !== undefined ? { waitMs: input.waitMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    },
    action,
  );
}
