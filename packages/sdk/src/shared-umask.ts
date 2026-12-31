/**
 * The file creation mask of work whose files other accounts read: `0o022`, so a directory is `755`, a
 * file `644` and an executable `755`.
 *
 * Git, a build and a package manager make most files without a mode, so they take the mask of the
 * process that runs them. Under `077` a release tree was `0700` and a unit with `User=` failed
 * `CHDIR` before its first instruction, and an install closed not only `node_modules` but the
 * package cache of the machine, from which every later project got the same closed files. The mask
 * is set where such work starts, so it does not depend on the shell it was started from. What must
 * stay private is written with exact modes and keeps them under any mask.
 */
const SHARED_UMASK = 0o022;

/** Runs `action` under `SHARED_UMASK` and gives the caller its own mask back when it finishes. */
export async function withSharedUmask<T>(action: () => Promise<T>): Promise<T> {
  const previous = process.umask(SHARED_UMASK);
  try {
    return await action();
  } finally {
    process.umask(previous);
  }
}
