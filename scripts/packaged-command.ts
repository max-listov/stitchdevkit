import { AsyncLocalStorage } from 'node:async_hooks';
import { commandText, runFiniteCommand } from 'stitchdevkit';
import { ambientEnvironmentWithoutInspector } from '../packages/sdk/src/command.ts';

/**
 * The packaged-consumer lane runs installers, CLIs and shell probes inside a scratch
 * consumer and reads what they print: text on both channels, the exit code for the lane to
 * judge. Each probe is stopped with its leader, and every caller states its own deadline.
 */
const PACKAGED_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

const additions = new AsyncLocalStorage<Readonly<Record<string, string>>>();

/** Run `work` with `values` laid over the environment of every packaged command it starts; nothing outside it sees them. */
export function withPackagedEnvironment<T>(
  values: Readonly<Record<string, string>>,
  work: () => Promise<T>,
): Promise<T> {
  return additions.run({ ...additions.getStore(), ...values }, work);
}

export interface PackagedCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export async function runPackagedCommand(
  argv: readonly [string, ...string[]],
  cwd: string,
  timeoutMs: number,
): Promise<PackagedCommandResult> {
  const outcome = await runFiniteCommand({
    argv,
    cwd,
    environment: ambientEnvironmentWithoutInspector(additions.getStore() ?? {}),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: PACKAGED_OUTPUT_MAX_BYTES } },
    timeoutMs,
  });
  if (outcome.exitCode === null)
    throw new Error(`Command terminated by signal: ${outcome.signal}`);
  return {
    exitCode: outcome.exitCode,
    stdout: commandText(outcome, 'stdout', { trim: true }),
    stderr: commandText(outcome, 'stderr', { trim: true }),
  };
}

/** The same run, refused unless it exits zero; returns stdout. */
export async function requirePackagedCommand(
  argv: readonly [string, ...string[]],
  cwd: string,
  timeoutMs: number,
): Promise<string> {
  const result = await runPackagedCommand(argv, cwd, timeoutMs);
  if (result.exitCode !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
    throw new Error(
      `Command failed (${result.exitCode}): ${argv.join(' ')}${output ? `\n${output}` : ''}`,
    );
  }
  return result.stdout;
}
