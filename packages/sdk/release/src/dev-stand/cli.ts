#!/usr/bin/env -S bun --no-env-file

import { QuickRunRefusal } from '../quick-run/contract.ts';
import { runDevkitDev } from './bin.ts';
import { DevStandRunnerRefusal } from './contract.ts';

/*
 * `devkit dev <command>`: typed repository DEV stand launcher over systemd (`bin.ts`).
 * A refusal prints one diagnostic line and exits 1.
 */
export async function runDevStandCli(
  args: readonly string[],
  options: {
    cwd?: string;
    hostSurface?: boolean;
    write?: (line: string) => void;
    writeError?: (line: string) => void;
  } = {},
): Promise<number> {
  try {
    return await runDevkitDev({
      cwd: options.cwd ?? process.cwd(),
      args,
      ...(options.hostSurface !== undefined ? { hostSurface: options.hostSurface } : {}),
      ...(options.write ? { write: options.write } : {}),
    });
  } catch (error) {
    if (!(error instanceof DevStandRunnerRefusal) && !(error instanceof QuickRunRefusal))
      throw error;
    (options.writeError ?? console.error)(`error: ${error.message}`);
    return 1;
  }
}

if (import.meta.main) {
  const exitCode = await runDevStandCli(Bun.argv.slice(2));
  if (exitCode !== 0) process.exitCode = exitCode;
}
