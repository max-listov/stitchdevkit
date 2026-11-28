#!/usr/bin/env bun

import { runReleaseTransactionObservationCli } from './release-transaction-observation.ts';

export async function runInstalledReleaseReceiptRead(input: {
  args: string[];
  run?: typeof runReleaseTransactionObservationCli;
}): Promise<void> {
  await (input.run ?? runReleaseTransactionObservationCli)('receipt-read', input.args);
}

if (import.meta.main) {
  await runInstalledReleaseReceiptRead({ args: Bun.argv.slice(2) });
}
