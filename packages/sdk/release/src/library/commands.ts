import {
  ambientEnvironmentWith,
  BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { runTerminalCommand } from '../../../src/terminal-command.ts';
import { askIdempotentGh } from '../transports/gh-idempotent.ts';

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

/**
 * One `gh` call that may be repeated without changing what it does (a read, a download that
 * overwrites, setting a state the release already wants), asked again by the loop a workflow-run
 * query uses (`askIdempotentGh`): after a transient HTTP status, a transport failure or a call that
 * outlived its deadline, each repeat said. Every other failure, and the last one, is the caller's
 * as it was. A call that creates something (a release, a workflow run) is not made through here:
 * its transport failure says nothing about whether the forge did it.
 */
export async function captureIdempotentGh(
  context: Pick<ReleaseContext, 'commands' | 'say'>,
  argv:
    | readonly ['gh', ...string[]]
    | ((attempt: number) => Promise<readonly ['gh', ...string[]]>),
  options: {
    timeoutMs?: number;
    attempts?: number;
    sleep?: (milliseconds: number) => Promise<void>;
  } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let asked: readonly ['gh', ...string[]] = typeof argv === 'function' ? ['gh'] : argv;
  return await askIdempotentGh({
    ask: async (attempt) => {
      asked = typeof argv === 'function' ? await argv(attempt) : argv;
      return await context.commands.capture(
        asked,
        options.timeoutMs === undefined ? undefined : { timeoutMs: options.timeoutMs },
      );
    },
    ...(options.attempts === undefined ? {} : { attempts: options.attempts }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    onRetry: ({ attempt, attempts, reason }) =>
      context.say(
        `→ ${asked.slice(0, 3).join(' ')}: the forge did not answer (${reason}); asking again, attempt ${attempt} of ${attempts}`,
      ),
  });
}

/** `releaseAnswer` for an idempotent `gh` call, repeated after a transient failure. */
export async function releaseGhAnswer(
  context: Pick<ReleaseContext, 'commands' | 'say'>,
  argv: readonly ['gh', ...string[]],
  options?: { timeoutMs?: number },
): Promise<string> {
  const outcome = await captureIdempotentGh(context, argv, options);
  if (outcome.exitCode !== 0)
    throw new Error(
      `${argv.join(' ')} exited ${outcome.exitCode}: ${outcome.stderr || outcome.stdout}`,
    );
  return outcome.stdout;
}
