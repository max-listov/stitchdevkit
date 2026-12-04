import { BUN_INSPECTOR_STRIPPED_ENVIRONMENT } from '../../../src/command.ts';
import {
  ambientEnvironmentWith,
  commandText,
  runFiniteCommand,
  runTerminalCommand,
} from '../../../src/index.ts';

/**
 * The commands a stage of a library release runs, behind one seam: a stage reads the answer of a
 * bounded command, or hands the terminal to a command whose output is the operator's.
 */
export interface ReleaseCommands {
  /** One bounded command whose answer the stage reads. */
  capture(
    argv: readonly [string, ...string[]],
    options?: { timeoutMs?: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** One command whose output is the operator's: it writes to the terminal. */
  terminal(argv: readonly [string, ...string[]]): Promise<number>;
}

/**
 * One release: the checkout, the version, the tag a stage acts on. A release of several tags runs
 * a stage that acts on a tag once per tag, each time with that tag here.
 */
export interface ReleaseContext {
  root: string;
  version: string;
  tag: string;
  commands: ReleaseCommands;
  say(line: string): void;
}

const CAPTURE_MAX_BYTES = 4 * 1024 * 1024;

/** The commands of a real release, run in `root`. */
export function checkoutCommands(root: string): ReleaseCommands {
  return {
    capture: async (argv, options = {}) => {
      const outcome = await runFiniteCommand({
        argv: [...argv],
        cwd: root,
        environment: ambientEnvironmentWith(BUN_INSPECTOR_STRIPPED_ENVIRONMENT),
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: CAPTURE_MAX_BYTES } },
        timeoutMs: options.timeoutMs ?? 120_000,
      });
      return {
        exitCode: outcome.exitCode ?? 1,
        stdout: commandText(outcome, 'stdout', { trim: true, invalid: 'replace' }),
        stderr: commandText(outcome, 'stderr', { trim: true, invalid: 'replace' }),
      };
    },
    terminal: async (argv) =>
      await runTerminalCommand({
        argv: [...argv],
        cwd: root,
        environment: ambientEnvironmentWith(BUN_INSPECTOR_STRIPPED_ENVIRONMENT),
        /* Room for a gate to stop its own processes and return what it paused. */
        stop: { target: 'leader', signal: 'SIGTERM', graceMs: 60_000 },
      }),
  };
}

/** A captured command that must succeed; its failure carries what the command said. */
export async function releaseAnswer(
  context: Pick<ReleaseContext, 'commands'>,
  argv: readonly [string, ...string[]],
  options?: { timeoutMs?: number },
): Promise<string> {
  const outcome = await context.commands.capture(argv, options);
  if (outcome.exitCode !== 0)
    throw new Error(
      `${argv.join(' ')} exited ${outcome.exitCode}: ${outcome.stderr || outcome.stdout}`,
    );
  return outcome.stdout;
}
