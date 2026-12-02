/**
 * The file creation mask the gate snapshot, gate controller and release transaction run under
 * (`0o022`: directories `755`, files `644`, executables `755`). A root shell with a private umask
 * such as `0077` otherwise strips group and other bits from `git clone`, `git checkout`, `mkdir`
 * and `bun install` (which chmods declared bins to `0700`), causing `prepare:sdk` and
 * `pack:release` to fail the packed bin contract on a healthy tree.
 */
export const GATE_UMASK = 0o022;

/** Run `action` under `GATE_UMASK` and restore the caller's umask when it finishes. */
export async function withGateUmask<T>(action: () => Promise<T>): Promise<T> {
  const previous = process.umask(GATE_UMASK);
  try {
    return await action();
  } finally {
    process.umask(previous);
  }
}
