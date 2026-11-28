import { NativeCommandError, runNativeCommand } from 'stitchkit/process';

const GIT_QUERY_TIMEOUT_MS = 60_000;

/**
 * One read-only `git -C <root> <args>` query under a deadline and an output budget.
 *
 * `null` is the answer "git cannot be asked here": the executable is absent or the query
 * exits non-zero (no work tree, no such config key). A deadline or an output overrun is a
 * failure of the check itself and propagates as the runner's own error, whose message names
 * which bound was hit. Git reads the caller's configuration, so the environment is ambient;
 * nothing a query starts outlives it. `stdin` is a finite request (a `cat-file --batch` list),
 * written whole and closed, so the query still ends by its own deadline.
 */
export async function gitQuery(
  root: string,
  args: string[],
  maxOutputBytes: number,
  stdin?: Uint8Array,
): Promise<Uint8Array | null> {
  try {
    const result = await runNativeCommand({
      executable: 'git',
      args: ['-C', root, ...args],
      envPolicy: 'ambient',
      descendants: 'terminate-after-leader',
      timeoutMs: GIT_QUERY_TIMEOUT_MS,
      capture: true,
      maxOutputBytes,
      ...(stdin === undefined
        ? {}
        : { stdin, maxStdinBytes: Math.max(1, stdin.byteLength) }),
    });
    return result.exitCode === 0 ? result.stdout : null;
  } catch (error) {
    if (error instanceof NativeCommandError && error.code === 'COMMAND_UNAVAILABLE')
      return null;
    throw error;
  }
}
