#!/usr/bin/env bun

import { z } from 'zod';
import { settleOpenReleases } from '../../release-history/settle.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import { closeNodeAbandonedRuns } from './abandoned-runs.ts';
import { nodeOption, parseFixedNodeReleaseArguments } from './cli-arguments.ts';

export async function runNodeAbandonedRuns(input: {
  args: string[];
  close?: typeof closeNodeAbandonedRuns;
  /** Settles the releases this machine launched on others and has not heard the end of. */
  settle?: () => Promise<{ open: number; settled: number }>;
  write?: (value: string) => void;
}): Promise<void> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--deployment': 'string',
    '--dry-run': 'flag',
  });
  const close = input.close ?? closeNodeAbandonedRuns;
  const selector = nodeOption(z.string().nullable(), options, '--deployment', null);
  const dryRun = nodeOption(z.boolean(), options, '--dry-run', false);
  const result = await close({ selector, dryRun });
  (input.write ?? console.log)(JSON.stringify(result));
  if (selector !== null || dryRun) return;
  /* The same question the other way round: a release whose launcher lost it is asked for at its node. */
  try {
    const { open, settled } = await (input.settle ?? settleOpenReleases)();
    if (open > 0)
      console.error(`release-history: ${settled} of ${open} open copies settled`);
  } catch (error) {
    // tolerates: the runs of this node are closed; the next pass asks for the copies again.
    console.error(
      `release-history-not-settled: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

if (import.meta.main)
  await runNodeCommandMain('node-abandoned-runs', () =>
    runNodeAbandonedRuns({ args: Bun.argv.slice(2) }),
  );
