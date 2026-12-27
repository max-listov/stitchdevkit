import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { CommandBoundError } from '../../../src/command-error.ts';
import { acquireRunScratch, type RunScratch } from '../../../src/run-scratch.ts';
import { boundedEngineCommandPath } from '../engine/command.ts';

// The exact-attempt jobs endpoint measured 5.305 s / 90,136 bytes on a
// successful release. Keep metadata finite while allowing that normal request.
/** How long one `gh` call may take: above three seconds, which a normal jobs request can need. */
export const GH_TIMEOUT_MS = 15_000;
const GH_MAX_OUTPUT_BYTES = 1_048_576;

/** Credentials remain in the existing CLI store; only its discovery inputs cross. */
export function githubCommandEnvironment(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Record<string, string> {
  const declared: Record<string, string> = {
    PATH: boundedEngineCommandPath(),
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
    NO_COLOR: '1',
  };
  for (const name of [
    'HOME',
    'XDG_CONFIG_HOME',
    'GH_CONFIG_DIR',
    'AppData',
    'GH_HOST',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'GH_ENTERPRISE_TOKEN',
    'GITHUB_ENTERPRISE_TOKEN',
  ]) {
    const value = environment[name];
    if (value) declared[name] = value;
  }
  return declared;
}

export interface GhOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** One bounded GitHub CLI call with an optional JSON request body. */
export async function boundedGh(input: {
  gh: string;
  args: string[];
  cwd: string;
  body?: string;
  /** The deadline of this call; `GH_TIMEOUT_MS` unless a caller bounds it tighter. */
  timeoutMs?: number;
}): Promise<GhOutcome> {
  const timeoutMs = input.timeoutMs ?? GH_TIMEOUT_MS;
  let bodyScratch: RunScratch | null = null;
  const args = [...input.args];
  if (input.body !== undefined) {
    bodyScratch = await acquireRunScratch({ prefix: 'devkit-github' });
    const bodyPath = path.join(bodyScratch.root, 'body.json');
    await writeFile(bodyPath, input.body);
    args.push('--input', bodyPath);
  }
  try {
    const result = await runFiniteCommand({
      argv: [input.gh, ...args],
      cwd: input.cwd,
      environment: { declared: githubCommandEnvironment() },
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: GH_MAX_OUTPUT_BYTES } },
      timeoutMs,
    });
    const stderr = commandText(result, 'stderr', { trim: true });
    return {
      exitCode: result.exitCode ?? -1,
      stdout: commandText(result, 'stdout', { trim: true }),
      stderr:
        result.exitCode === null
          ? [`gh terminated by ${result.signal}`, stderr].filter(Boolean).join('\n')
          : stderr,
    };
  } catch (error) {
    if (error instanceof CommandBoundError)
      return {
        exitCode: -1,
        stdout: '',
        stderr:
          error.code === 'timeout'
            ? `gh command timeout exceeded (${timeoutMs} ms)`
            : `gh command output budget exceeded (${GH_MAX_OUTPUT_BYTES} bytes)`,
      };
    throw error;
  } finally {
    await bodyScratch?.release();
  }
}
