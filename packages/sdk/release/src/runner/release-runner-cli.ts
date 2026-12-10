#!/usr/bin/env -S bun --no-env-file

import { formatCliError, suggestNextCommand } from '../cli/errors.ts';
import { isReleaseRefusal } from '../contract/release-refusal.ts';
import type { ReleaseNodeBindingContext } from '../release/project-node-binding.ts';
import { ReleaseRunnerRefusal, runDevkitRelease } from './release-runner-bin.ts';

/*
 * `devkit release <command>`: the release runner of a project that keeps only its declaration
 * (`release-runner-bin.ts`). A refusal before any command is one line plus Next command and exit 1.
 */
export async function runReleaseRunnerCli(
  args: string[],
  options: {
    cwd?: string;
    program?: string;
    write?: (line: string) => void;
    writeError?: (line: string) => void;
    node?: ReleaseNodeBindingContext;
  } = {},
): Promise<number> {
  const previousExitCode = process.exitCode;
  process.exitCode = 0;
  try {
    await runDevkitRelease({
      cwd: options.cwd ?? process.cwd(),
      args,
      program: options.program ?? Bun.main,
      ...(options.write ? { write: options.write } : {}),
      ...(options.node ? { node: options.node } : {}),
    });
    const code = typeof process.exitCode === 'number' ? process.exitCode : 0;
    return code;
  } catch (error) {
    /* A declaration refused as it is imported (`node-fact-in-declaration`) is answered the same way. */
    if (!(error instanceof ReleaseRunnerRefusal) && !isReleaseRefusal(error)) throw error;
    const cmd = args[0] && !args[0].startsWith('-') ? args[0] : 'release';
    (options.writeError ?? console.error)(
      formatCliError({
        command: cmd,
        message: error.message,
        nextCommand: suggestNextCommand(cmd, error),
      }).trimEnd(),
    );
    return 1;
  } finally {
    if (previousExitCode !== undefined && process.exitCode === 0) {
      process.exitCode = previousExitCode;
    }
  }
}

if (import.meta.main) {
  process.exitCode = await runReleaseRunnerCli(Bun.argv.slice(2));
}
