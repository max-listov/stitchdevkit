#!/usr/bin/env bun

import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import { parseFixedNodeReleaseArguments } from '../release/cli-arguments.ts';
import { readWireServiceStatus } from './wire-service-status.ts';

/** Print what this node publishes for application Wire services and whether each is answerable. Reads only. */
export async function runNodeWireServiceStatus(input: {
  args: string[];
  targetRoot?: string;
  write?: (value: string) => void;
}): Promise<void> {
  parseFixedNodeReleaseArguments(input.args, {});
  const paths = hostAppsPlatformPaths(
    input.targetRoot ? { targetRoot: input.targetRoot } : {},
  );
  const profile = await readHostAppsProfile(
    input.targetRoot ? { profileFile: paths.profileFile } : {},
  );
  const status = await readWireServiceStatus({
    profile,
    paths,
    targetRoot: nodeTargetRoot({ targetRoot: input.targetRoot }),
  });
  (input.write ?? console.log)(JSON.stringify(status));
}

if (import.meta.main)
  await runNodeCommandMain('node-wire-service-status', () =>
    runNodeWireServiceStatus({ args: Bun.argv.slice(2) }),
  );
