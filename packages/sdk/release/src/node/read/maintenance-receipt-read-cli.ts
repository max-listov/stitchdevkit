#!/usr/bin/env bun

import { z } from 'zod';
import { runNodeCommandMain } from '../commands/answer.ts';
import {
  NodeCliUsageError,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../release/cli-arguments.ts';
import { readNodeMaintenanceReceipt } from './maintenance-receipt-read.ts';

export async function runNodeMaintenanceReceiptRead(input: {
  args: string[];
  write?: (value: string) => void;
}): Promise<void> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--reference': 'string',
    '--max-bytes': 'integer',
  });
  const reference = options['--reference'];
  if (typeof reference !== 'string')
    throw new NodeCliUsageError('--reference is required', null);
  const result = await readNodeMaintenanceReceipt({
    reference,
    maxBytes: nodeOption(z.number(), options, '--max-bytes', 262_144),
  });
  (input.write ?? console.log)(JSON.stringify(result));
}

if (import.meta.main)
  await runNodeCommandMain('node-maintenance-receipt-read', () =>
    runNodeMaintenanceReceiptRead({ args: Bun.argv.slice(2) }),
  );
