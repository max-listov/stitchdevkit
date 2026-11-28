import { CommandBoundError, commandText, runFiniteCommand } from 'stitchdevkit';
import type { ReadCommand } from './status-line.ts';

/** Each question gets a few seconds: a state that takes longer to ask is not a status. */
const QUESTION_TIMEOUT_MS = 8_000;
const QUESTION_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * One question to the machine. `code` is the command's exit code, or `null` when it did not
 * finish: it overran its deadline or output budget, or a signal ended it. Every caller reads
 * `null` as "could not ask".
 */
export async function run(
  argv: readonly string[],
  options: { cwd?: string; privileged?: boolean } = {},
): ReturnType<ReadCommand> {
  const [executable, ...args] = options.privileged ? ['sudo', '-n', ...argv] : argv;
  if (!executable) throw new Error('A question names an executable');
  try {
    const outcome = await runFiniteCommand({
      argv: [executable, ...args],
      cwd: options.cwd ?? process.cwd(),
      environment: 'ambient',
      descendants: {
        leave:
          'an ssh ControlPersist master from the operator configuration serves the next connection',
      },
      output: { capture: { maxBytes: QUESTION_OUTPUT_MAX_BYTES } },
      timeoutMs: QUESTION_TIMEOUT_MS,
    });
    return {
      code: outcome.exitCode,
      out: commandText(outcome, 'stdout', { trim: true, invalid: 'replace' }),
    };
  } catch (error) {
    if (error instanceof CommandBoundError) return { code: null, out: '' };
    throw error;
  }
}
