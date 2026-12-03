#!/usr/bin/env bun

import { z } from 'zod';
import { readNodeMemoryPauses } from '../../run/node-memory-pauses.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import {
  type NodeOptionKind,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../release/cli-arguments.ts';
import { DEFAULT_STAND_PAUSES_HOURS, renderStandPauses } from './stand-pauses-cli.ts';

const ALLOWED_OPTIONS: Readonly<Record<string, NodeOptionKind>> = {
  '--stand': 'string',
  '--hours': 'integer',
  '--json': 'flag',
};

/**
 * Read-only node command reporting active, orphaned, and settling stand pauses plus recent pause
 * history. Accepts only fixed filter/format flags and zero caller-selected filesystem paths.
 */
export async function runNodeStandPausesRead(input: {
  args: string[];
  write?: (text: string) => void;
  profileFile?: string;
  recordsDirectory?: string;
  policyDirectory?: string;
  progressRoot?: string;
  now?: () => Date;
}): Promise<number> {
  const options = parseFixedNodeReleaseArguments(input.args, ALLOWED_OPTIONS);
  const stand =
    options['--stand'] === undefined
      ? undefined
      : nodeOption(z.string().min(1), options, '--stand');
  const hours =
    typeof options['--hours'] === 'number'
      ? options['--hours']
      : DEFAULT_STAND_PAUSES_HOURS;
  const asJson = options['--json'] === true;

  const snapshot = await readNodeMemoryPauses({
    ...(input.profileFile === undefined ? {} : { profileFile: input.profileFile }),
    ...(input.recordsDirectory === undefined
      ? {}
      : { recordsDirectory: input.recordsDirectory }),
    ...(input.policyDirectory === undefined
      ? {}
      : { policyDirectory: input.policyDirectory }),
    ...(input.progressRoot === undefined ? {} : { progressRoot: input.progressRoot }),
    ...(stand === undefined ? {} : { stand }),
    historyWindowMs: hours * 60 * 60 * 1_000,
    ...(input.now === undefined ? {} : { now: input.now }),
  });

  const write =
    input.write ??
    ((text: string) => {
      process.stdout.write(text);
    });
  write(
    asJson
      ? `${JSON.stringify(snapshot)}\n`
      : renderStandPauses(snapshot, {
          ...(stand === undefined ? {} : { stand }),
          hours,
        }),
  );
  return snapshot.status === 'unavailable' ? 1 : 0;
}

if (import.meta.main) {
  await runNodeCommandMain('node-stand-pauses-read', () =>
    runNodeStandPausesRead({ args: Bun.argv.slice(2) }),
  );
}
