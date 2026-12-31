import {
  ambientEnvironmentWith,
  type CommandOutcome,
  runFiniteCommand,
} from '../../../src/command.ts';
import { boundedEngineCommandPath } from '../engine/command.ts';
import { WorkBackupRefusal } from './refusal.ts';

const ANSWER_BYTES = 64 * 1024 * 1024;

/** The programs a copy needs beside Git and the shell; a machine without one is told its name. */
export function requireTools(names: readonly string[]): void {
  const missing = names.filter(
    (name) => Bun.which(name, { PATH: boundedEngineCommandPath() }) === null,
  );
  if (missing.length > 0)
    throw new WorkBackupRefusal(
      'work-backup-tool-missing',
      `${missing.join(', ')} is not installed; a copy is packed with zstd and closed with age`,
    );
}

/** One command whose answer is read. Its tools come from the fixed folders of the machine, also under a scheduler. */
export async function answerOf(
  argv: readonly [string, ...string[]],
  options: {
    timeoutMs: number;
    cwd?: string;
    environment?: Readonly<Record<string, string | undefined>>;
  },
): Promise<CommandOutcome> {
  return await runFiniteCommand({
    argv,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    environment: ambientEnvironmentWith({
      PATH: boundedEngineCommandPath(),
      /* Otherwise a tar made on macOS holds a second file with the attributes of each one. */
      COPYFILE_DISABLE: '1',
      ...options.environment,
    }),
    descendants: 'terminate-after-leader',
    timeoutMs: options.timeoutMs,
    output: { capture: { maxBytes: ANSWER_BYTES } },
  });
}

/** What a command that did not end well said last. */
export const lastWords = (outcome: CommandOutcome): string =>
  Buffer.from(outcome.stderr).toString('utf8').trim().split('\n').at(-1)?.trim() ||
  (outcome.exitCode === null
    ? `ended by ${outcome.signal ?? 'a signal'}`
    : `exit ${outcome.exitCode}`);
