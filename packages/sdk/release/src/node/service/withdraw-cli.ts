#!/usr/bin/env bun

import { z } from 'zod';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import { nodeOption, parseFixedNodeReleaseArguments } from '../release/cli-arguments.ts';
import { withdrawWireService } from './wire-service.ts';

/**
 * Take an application's Wire service off this node: out of the wire configuration, then its files.
 *
 * The inverse of `node-service-declare --service <name>`, run by the same installer or deploy script
 * when the application is stopped or removed. `--check` answers whether the service would be withdrawn
 * without touching anything. With `--socket` the service is taken back only while the declaration binds
 * that socket: a unit stopping must not remove what another owner has since published. Without it the
 * command is an operator's, and removes whatever is declared.
 */
export async function runNodeServiceWithdraw(input: {
  args: string[];
  targetRoot?: string;
  write?: (value: string) => void;
}): Promise<void> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--check': 'flag',
    '--service': 'string',
    '--socket': 'string',
  });
  const targetRoot = nodeTargetRoot({ targetRoot: input.targetRoot });
  const paths = hostAppsPlatformPaths(
    input.targetRoot ? { targetRoot: input.targetRoot } : {},
  );
  const profile = await readHostAppsProfile(
    input.targetRoot ? { profileFile: paths.profileFile } : {},
  );
  const answer = await withdrawWireService({
    profile,
    paths,
    targetRoot,
    service: nodeOption(z.string().min(1), options, '--service'),
    check: options['--check'] !== undefined,
    ...(options['--socket'] === undefined
      ? {}
      : {
          expectedBinding: {
            socketPath: nodeOption(z.string().min(1), options, '--socket'),
          },
        }),
  });
  (input.write ?? console.log)(JSON.stringify(answer));
}

if (import.meta.main)
  await runNodeCommandMain('node-service-withdraw', () =>
    runNodeServiceWithdraw({ args: Bun.argv.slice(2) }),
  );
