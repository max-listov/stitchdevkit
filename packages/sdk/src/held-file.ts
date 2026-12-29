import type { FileHandle } from 'node:fs/promises';

const held = new Set<FileHandle>();

/**
 * Keep the file of a kernel lock open until the lock is given back.
 *
 * A `FileHandle` nobody refers to is closed by the garbage collector, and the kernel then drops the
 * `flock` of a process that is alive and still counts on it. Whoever hands a lock out as a function
 * cannot know that its caller keeps the function.
 */
export function keepFileOpen(handle: FileHandle): () => void {
  held.add(handle);
  return () => {
    held.delete(handle);
  };
}
