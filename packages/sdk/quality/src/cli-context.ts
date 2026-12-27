import { resolve } from 'node:path';
import type { StepOutputObserver } from '../../src/step-output.ts';

/**
 * What one `devkit quality` command is given and what it may do with it.
 *
 * A command reads its options and paths, writes lines to two streams and returns the
 * exit code. It never exits the process and never prints on its own, so a test runs it
 * in-process with the streams captured, and the entry point is the only place that
 * turns a returned number into an exit.
 */
export interface CliContext {
  /** Flags that were given, by name; a switch maps to the empty string. */
  options: ReadonlyMap<string, string>;
  /** Everything that was not a flag or a flag's value, in order. */
  paths: readonly string[];
  /** The directory the command runs in. */
  cwd: string;
  /** The package's own root, where the rule templates live. */
  packageRoot: string;
  /**
   * The process environment, read by a command that locates a user's own configuration (`stamp`
   * finds the owner file by `XDG_CONFIG_HOME` and `HOME`). Absent, such a command knows of none.
   */
  environment?: ProcessEnvironment;
  onStepOutput?: StepOutputObserver;
  out(line: string): void;
  err(line: string): void;
}

/** A process environment as a command reads it: names to values, never written. */
export type ProcessEnvironment = Readonly<Record<string, string | undefined>>;

export type CliCommand = (context: CliContext) => Promise<number>;

/** A command that has said why it stops and with which code; the runner returns the code. */
export class CliExit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
    this.name = 'CliExit';
  }
}

/** Print the reason on the error stream and stop the command with `code`. */
export function refuse(context: CliContext, message: string, code: number): never {
  context.err(message);
  throw new CliExit(code);
}

/** A path the command was given, resolved against the directory it runs in. */
export function resolvePath(context: CliContext, path: string): string {
  return resolve(context.cwd, path);
}

/** The text of whatever was thrown, as the command prints it. */
export function describeFailure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A comma-separated option as a trimmed, non-empty list; absent when the option was not given. */
export function listOption(context: CliContext, flag: string): string[] | undefined {
  return context.options
    .get(flag)
    ?.split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}
