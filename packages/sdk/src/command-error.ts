import { existsSync } from 'node:fs';
import { NativeCommandError } from 'stitchkit/process';
import { CodedError } from './coded-error.ts';

/** The bound a finite command overran: its deadline or its output budget. */
type CommandBoundCode = 'timeout' | 'output-budget';

const BOUND_MESSAGES: Readonly<Record<CommandBoundCode, string>> = {
  timeout: 'command-timeout-exceeded',
  'output-budget': 'host-command-output-budget-exceeded',
};

/**
 * A finite command that overran its time or output bound. Callers branch on `code`
 * (or `overranCommandBound`), never on the message; the message is the stable
 * operator-facing text and the native runner's own error stays the `cause`.
 */
export class CommandBoundError extends CodedError<CommandBoundCode> {
  constructor(code: CommandBoundCode, options?: ErrorOptions) {
    super(code, BOUND_MESSAGES[code], options);
  }
}

/** True when `error` is a command that overran the named bound. */
export function overranCommandBound(error: unknown, code: CommandBoundCode): boolean {
  return error instanceof CommandBoundError && error.code === code;
}

/**
 * The command could not be started: its executable is not found or not runnable in the command's
 * environment, or the directory it was asked to start in does not exist. The operating system
 * answers both with the same `ENOENT` naming the executable, so the directory is looked at here:
 * a missing working directory reported as a missing tool sends the reader to check a binary that
 * is there.
 */
export class CommandStartError extends Error {
  readonly executable: string;
  /** The working directory that does not exist, when that is why the command did not start. */
  readonly missingDirectory: string | null;

  constructor(
    executable: string,
    options?: ErrorOptions & { missingDirectory?: string | null },
  ) {
    const missingDirectory = options?.missingDirectory ?? null;
    super(
      missingDirectory === null
        ? `Command executable is unavailable: ${executable}`
        : `Command working directory does not exist: ${missingDirectory} (starting ${executable})`,
      options,
    );
    this.name = 'CommandStartError';
    this.executable = executable;
    this.missingDirectory = missingDirectory;
  }
}

/**
 * What the native runner says about a failed command, in the domain errors every caller
 * shares: one budget error, one timeout error, one start error, the runner's own error as
 * the cause. Anything else passes through unchanged.
 */
export function translateNativeCommandError(
  error: unknown,
  executable: string,
  cwd?: string,
): never {
  if (error instanceof NativeCommandError) {
    if (error.code === 'COMMAND_UNAVAILABLE')
      throw new CommandStartError(executable, {
        cause: error,
        missingDirectory: cwd !== undefined && !existsSync(cwd) ? cwd : null,
      });
    if (error.code === 'COMMAND_LIMIT') {
      if (error.reason === 'output-budget')
        throw new CommandBoundError('output-budget', { cause: error });
      if (error.reason === 'deadline')
        throw new CommandBoundError('timeout', { cause: error });
    }
  }
  throw error;
}
