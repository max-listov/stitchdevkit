#!/usr/bin/env bun

import { z } from 'zod';
import { runNodeCommandMain } from '../commands/answer.ts';
import { closeNodeAbandonedRuns } from './abandoned-runs.ts';
import { nodeOption, parseFixedNodeReleaseArguments } from './cli-arguments.ts';

export async function runNodeAbandonedRuns(input: {
  args: string[];
  close?: typeof closeNodeAbandonedRuns;
  write?: (value: string) => void;
}): Promise<void> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--deployment': 'string',
    '--dry-run': 'flag',
  });
  const close = input.close ?? closeNodeAbandonedRuns;
  const result = await close({
    selector: nodeOption(z.string().nullable(), options, '--deployment', null),
    dryRun: nodeOption(z.boolean(), options, '--dry-run', false),
  });
  (input.write ?? console.log)(JSON.stringify(result));
}

if (import.meta.main)
  await runNodeCommandMain('node-abandoned-runs', () =>
    runNodeAbandonedRuns({ args: Bun.argv.slice(2) }),
  );
