#!/usr/bin/env bun

import { runReleaseTransactionObservationCli } from './release-transaction-observation.ts';

export async function runInstalledReleaseObservationRead(input: {
  args: string[];
  run?: typeof runReleaseTransactionObservationCli;
}): Promise<void> {
  await (input.run ?? runReleaseTransactionObservationCli)('read', input.args);
}

if (import.meta.main) {
  await runInstalledReleaseObservationRead({ args: Bun.argv.slice(2) });
}
