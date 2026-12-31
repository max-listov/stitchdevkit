import { commandText, runFiniteCommand } from '../../../src/command.ts';

/** A program of the system that answers a question about the machine, with nothing of the caller's environment. */
export async function askSystem(argv: readonly [string, ...string[]]): Promise<{
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const result = await runFiniteCommand({
    argv,
    environment: { declared: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } },
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 16_384 } },
    timeoutMs: 5_000,
  });
  return {
    exitCode: result.exitCode,
    stdout: commandText(result, 'stdout', { trim: false }),
    stderr: commandText(result, 'stderr', { trim: false }),
  };
}
