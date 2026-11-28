import path from 'node:path';
import {
  type KernelFileLockHolder,
  KernelFileLockTimeoutError,
  withKernelFileLock,
} from '../system/kernel-file-lock.ts';

/** How long a node writer queues behind another before it reports the contention. */
export const NODE_STATE_LOCK_WAIT_MS = 10_000;

/** Only acquisition of this lock timed out; the protected action never started. */
export class NodeStateLockTimeoutError extends Error {
  readonly holder: KernelFileLockHolder | null;
  constructor(
    readonly lockName: string,
    cause: KernelFileLockTimeoutError,
  ) {
    super(`node-state-lock-timeout: ${lockName} is held by another writer on this node`, {
      cause,
    });
    this.name = 'NodeStateLockTimeoutError';
    this.holder = cause.holder;
  }
}

export function nodeStateLockFile(stateRoot: string, name: string): string {
  if (!path.isAbsolute(stateRoot)) throw new Error('node state root must be absolute');
  return path.join(stateRoot, 'locks', `${name}.lock`);
}

/**
 * A named domain lock under `<stateRoot>/locks`: read, decide and write as one step.
 *
 * It is the kernel flock of `kernel-file-lock.ts` with a node-scoped name and a
 * shorter wait, so a writer that died anywhere — even between creating the file
 * and recording itself — never leaves a lock someone must judge stale.
 */
export async function withNodeStateLock<T>(
  input: {
    stateRoot: string;
    name: string;
    waitMs?: number;
    signal?: AbortSignal;
    /** Leave existing lock contents and mode in place during an admission check. */
    preserveExisting?: boolean;
  },
  action: () => Promise<T>,
): Promise<T> {
  let entered = false;
  try {
    return await withKernelFileLock(
      nodeStateLockFile(input.stateRoot, input.name),
      () => {
        entered = true;
        return action();
      },
      input.signal,
      input.waitMs ?? NODE_STATE_LOCK_WAIT_MS,
      input.preserveExisting ? { trace: false, preserveExisting: true } : undefined,
    );
  } catch (cause) {
    if (!entered && cause instanceof KernelFileLockTimeoutError)
      throw new NodeStateLockTimeoutError(input.name, cause);
    throw cause;
  }
}
