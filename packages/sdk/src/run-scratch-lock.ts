import { closeSync, constants, openSync } from 'node:fs';
import type { KernelFlock } from './kernel-flock.ts';

/** Native tmpfiles honors a flock on the child directory, not a marker inside it. */
export function holdRunScratchDirectory(root: string, flock: KernelFlock): () => void {
  const fd = openSync(root, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!flock.tryLock(fd, 'shared'))
      throw new Error(`run-scratch-lock-unavailable: ${root}`);
  } catch (cause) {
    closeSync(fd);
    throw cause;
  }
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    closeSync(fd);
  };
}
