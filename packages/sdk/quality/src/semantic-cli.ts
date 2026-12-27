#!/usr/bin/env -S bun --no-env-file

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StepOutputObserver } from '../../src/step-output.ts';
import type { ProcessEnvironment } from './cli-context.ts';
import { runSemanticCli } from './cli-run.ts';

/*
 * The command line is `cli-run.ts` and the `cli-*` modules beside it, one per operation; this
 * file only gives them the process: its arguments, its directory, its environment and its two streams, and
 * ends it with the code they return.
 */
/** Run `devkit quality` and return the process exit code. */
export async function runQualityCli(
  args: readonly string[],
  output?: {
    cwd?: string;
    environment?: ProcessEnvironment;
    onStepOutput?: StepOutputObserver;
    out?: (line: string) => void;
    err?: (line: string) => void;
  },
): Promise<number> {
  return runSemanticCli(args, {
    cwd: output?.cwd ?? process.cwd(),
    packageRoot: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
    environment: output?.environment ?? Bun.env,
    ...(output?.onStepOutput ? { onStepOutput: output.onStepOutput } : {}),
    out: output?.out ?? ((line) => console.log(line)),
    err: output?.err ?? ((line) => console.error(line)),
  });
}

if (import.meta.main) {
  process.exit(await runQualityCli(process.argv.slice(2)));
}
