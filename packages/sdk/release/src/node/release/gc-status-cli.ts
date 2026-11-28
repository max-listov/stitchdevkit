#!/usr/bin/env bun

import { readReleaseGcStatusAt } from '../../engine/gc-status.ts';
import { gcIntentsRootOf } from '../../engine/layout.ts';
import {
  catalogRuntimeRoots,
  defaultHostAppsCatalogFile,
} from '../../host-apps/catalog.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import { parseFixedNodeReleaseArguments } from './cli-arguments.ts';

/**
 * What the retention of the release trees of this node's deployments is doing: counts by state and the
 * latest intents of each runtime root. Reads only; nothing here collects.
 */
export async function runNodeReleaseGcStatus(input: {
  args: string[];
  write?: (value: string) => void;
}): Promise<number> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--runtime-root': 'string',
  });
  const declared = options['--runtime-root'];
  const roots =
    typeof declared === 'string'
      ? [declared]
      : await catalogRuntimeRoots(defaultHostAppsCatalogFile());
  const statuses = [];
  for (const runtimeRoot of roots)
    statuses.push({
      runtimeRoot,
      status: await readReleaseGcStatusAt(gcIntentsRootOf(runtimeRoot)),
    });
  (input.write ?? console.log)(
    JSON.stringify({ schema: 'node-release-gc-status/v1', roots: statuses }),
  );
  return 0;
}

if (import.meta.main)
  await runNodeCommandMain('node-release-gc-status', () =>
    runNodeReleaseGcStatus({ args: Bun.argv.slice(2) }),
  );
