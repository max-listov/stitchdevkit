#!/usr/bin/env bun

import { runReleaseTransactionObservationCli } from './release-transaction-observation.ts';

export async function runInstalledReleaseLogRead(input: {
  args: string[];
  run?: typeof runReleaseTransactionObservationCli;
}): Promise<void> {
  await (input.run ?? runReleaseTransactionObservationCli)('log-read', input.args);
}

if (import.meta.main) {
  await runInstalledReleaseLogRead({ args: Bun.argv.slice(2) });
}
