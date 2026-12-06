#!/usr/bin/env -S bun --no-env-file

import { ReleaseRunnerRefusal, runDevkitRelease } from './release-runner-bin.ts';

/*
 * `devkit-release <command>`: the release runner of a project that keeps only its declaration
 * (`release-runner-bin.ts`). A refusal before any command is one line and exit 1; what a command
 * says is its own.
 */
try {
  await runDevkitRelease({
    cwd: process.cwd(),
    args: Bun.argv.slice(2),
    program: Bun.main,
  });
} catch (error) {
  if (!(error instanceof ReleaseRunnerRefusal)) throw error;
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
}
