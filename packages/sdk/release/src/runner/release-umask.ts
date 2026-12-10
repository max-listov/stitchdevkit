/**
 * The file creation mask every engine command runs under on its node: `0o022`, so a directory the
 * release makes is `755`, a file `644` and an executable `755`.
 *
 * A release tree is read by the accounts its units run as, and most of it is not made with a
 * mode: Git checks the tree out, the project's own build writes its output, a package manager
 * installs its dependencies. Each of them takes the mask of the process that runs it. A release
 * the service manager starts already has this mask (a systemd service's `UMask=` defaults to
 * `0022`), and a release an operator started from a root shell with `umask 077` had that one: its
 * tree was `0700` and a unit with `User=` failed `CHDIR` before its first instruction. The mask is
 * the engine's, set once where every engine command enters, so a release does not depend on who
 * started it; what must stay private (environments, bindings, state) is written with exact modes
 * and keeps them under any mask.
 */
export const RELEASE_UMASK = 0o022;

/** Runs `action` under `RELEASE_UMASK` and gives the caller its own mask back when it finishes. */
export async function withReleaseUmask<T>(action: () => Promise<T>): Promise<T> {
  const previous = process.umask(RELEASE_UMASK);
  try {
    return await action();
  } finally {
    process.umask(previous);
  }
}
