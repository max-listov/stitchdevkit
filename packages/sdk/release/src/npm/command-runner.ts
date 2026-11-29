import {
  commandText,
  declaredEnvironment,
  runFiniteCommand,
} from '../../../src/command.ts';
import {
  type NpmCommandResult,
  type NpmCommandRunner,
  NpmPublicationError,
} from './contracts.ts';

const COMMAND_CAPTURE_MAX_BYTES = 4 * 1024 * 1024;

/** Default finite command runner for `npm` backed by DevKit's single process launcher. */
export const runNpmFiniteCommand: NpmCommandRunner = async (input) => {
  try {
    const outcome = await runFiniteCommand({
      argv: input.argv,
      cwd: input.cwd,
      environment: input.env ? declaredEnvironment(input.env) : 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: COMMAND_CAPTURE_MAX_BYTES } },
      timeoutMs: input.timeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const exitCode = outcome.exitCode ?? 1;
    const stdout = commandText(outcome, 'stdout', { trim: false, invalid: 'replace' });
    const stderr = commandText(outcome, 'stderr', { trim: false, invalid: 'replace' });
    const result: NpmCommandResult = { exitCode, stdout, stderr };
    return result;
  } catch (cause) {
    if (input.signal?.aborted) {
      throw new NpmPublicationError('aborted', `${input.argv.join(' ')} aborted`, {
        cause,
      });
    }
    throw cause;
  }
};
