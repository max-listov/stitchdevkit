import { commandText, runFiniteCommand } from '../command.ts';

export class DarwinProcessUnavailableError extends Error {
  constructor(
    readonly pid: number,
    readonly operation: 'argv' | 'executable' | 'parent' | 'cwd',
    readonly errno: number | null = null,
  ) {
    super(
      `Consumer updater native ${operation} unavailable for pid ${pid}${errno === null ? '' : ` (native errno ${errno})`}`,
    );
  }
}

/**
 * One fixed-path system tool (`ps`, `lsof`) run from the root directory: a bounded query
 * whose trimmed stdout and exit code the caller judges. A signal death is a refusal, never
 * an exit code.
 */
export async function darwinToolOutput(
  argv: readonly [string, ...string[]],
  budget: { timeoutMs: number; maxBytes: number },
  execute: typeof runFiniteCommand = runFiniteCommand,
): Promise<{ exitCode: number; stdout: string }> {
  const outcome = await execute({
    argv,
    cwd: '/',
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: budget.maxBytes } },
    timeoutMs: budget.timeoutMs,
  });
  if (outcome.exitCode === null)
    throw new Error(`Command terminated by signal: ${outcome.signal}`);
  return {
    exitCode: outcome.exitCode,
    stdout: commandText(outcome, 'stdout', { trim: true }),
  };
}
