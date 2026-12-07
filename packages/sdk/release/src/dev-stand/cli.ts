#!/usr/bin/env -S bun --no-env-file

import { runDevkitDev } from './bin.ts';
import { DevStandRunnerRefusal } from './contract.ts';

/*
 * `devkit-dev <command>`: typed repository DEV stand launcher over systemd (`bin.ts`).
 * A refusal prints one diagnostic line and exits 1.
 */
if (import.meta.main) {
  try {
    const exitCode = await runDevkitDev({
      cwd: process.cwd(),
      args: Bun.argv.slice(2),
    });
    if (exitCode !== 0) process.exitCode = exitCode;
  } catch (error) {
    if (!(error instanceof DevStandRunnerRefusal)) throw error;
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  }
}
