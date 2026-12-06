#!/usr/bin/env -S bun --no-env-file

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSemanticCli } from './cli-run.ts';

/*
 * The command line is `cli-run.ts` and the `cli-*` modules beside it, one per operation; this
 * file only gives them the process: its arguments, its directory, its environment and its two streams, and
 * ends it with the code they return.
 */
process.exit(
  await runSemanticCli(process.argv.slice(2), {
    cwd: process.cwd(),
    packageRoot: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
    environment: Bun.env,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  }),
);
