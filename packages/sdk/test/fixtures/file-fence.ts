import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import timers from 'node:timers/promises';
import { kernelFlock } from '../../src/kernel-flock.ts';

/** How often a fence that waits asks again. */
const FENCE_RETRY_MS = 25;

/**
 * Runs `action` while a non-blocking exclusive kernel `flock` is held, or reports that another
 * holder has it.
 *
 * The lock lives on an open file descriptor in this process (Linux and macOS, with no lock-holder
 * child): process-group signals during graceful unwind cannot drop the lock before the holder
 * finishes, and on `SIGKILL` the kernel closes the descriptor and releases the lock immediately.
 * Filesystem and permission failures (`ENOENT`, `EACCES`, `EROFS`, `ELOOP`, `EISDIR`) are thrown
 * rather than masked as contention.
 *
 * One attempt by default. `waitMs` keeps asking for that long first, for a caller that would read
 * a refusal as «somebody else is doing this work»: a reader that only asks whether the lock is
 * free holds it for an instant, and that instant is not somebody doing the work.
 */
export async function withFileFence<T>(input: {
  lockFile: string;
  action: () => Promise<T>;
  waitMs?: number;
}): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const flock = await kernelFlock();
  const handle = await open(
    input.lockFile,
    constants.O_RDONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o644,
  );
  let locked = false;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      throw new Error(`file-fence-not-regular: ${input.lockFile}`);
    }
    locked = flock.tryLock(handle.fd, 'exclusive');
    const deadline = performance.now() + (input.waitMs ?? 0);
    while (!locked && performance.now() < deadline) {
      await timers.setTimeout(FENCE_RETRY_MS);
      locked = flock.tryLock(handle.fd, 'exclusive');
    }
    if (!locked) return { acquired: false };
    return { acquired: true, value: await input.action() };
  } finally {
    try {
      if (locked) {
        try {
          flock.unlock(handle.fd);
        } catch {
          // tolerates: closing the descriptor below releases the kernel flock without masking an action error.
        }
      }
    } finally {
      await handle.close();
    }
  }
}
