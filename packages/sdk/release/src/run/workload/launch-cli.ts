#!/usr/bin/env -S bun --no-env-file

import { writeFileAtomic } from 'stitchkit/files';
import { runNodeCommandMain } from '../../node/commands/answer.ts';
import {
  NodeCliUsageError,
  type NodeOptionKind,
} from '../../node/release/cli-arguments.ts';
import { RunWorkloadError } from './errors.ts';
import {
  type WorkloadLaunchResult,
  WorkloadLaunchResultSchema,
} from './launch-contract.ts';
import { executeLaunch } from './launch-execute.ts';
import { readWorkloadLaunchRequest } from './launch-request.ts';
import {
  describeLaunchProtocol,
  failedLaunchResult,
  launchExitCode,
  parseLaunchArguments,
  WORKLOAD_LAUNCH_EXIT_CODES,
} from './launch-result.ts';

async function launchResult(requestFile: string): Promise<WorkloadLaunchResult> {
  try {
    const request = await readWorkloadLaunchRequest(requestFile);
    return await executeLaunch(request);
  } catch (error) {
    return failedLaunchResult(error);
  }
}

/** The launcher's command line: both flags, in this order, each naming its own absolute file. */
const LAUNCH_OPTIONS = { '--request': 'string', '--result': 'string' } satisfies Record<
  string,
  NodeOptionKind
>;

function launchArgumentsOrUsage(args: readonly string[]) {
  try {
    return parseLaunchArguments(args);
  } catch (error) {
    if (!(error instanceof RunWorkloadError)) throw error;
    /* The payload's own exit code is passed through, so a refused command line is `refused`. */
    throw new NodeCliUsageError(
      `${error.message}: --request and --result, in this order, name two distinct absolute files`,
      LAUNCH_OPTIONS,
      false,
      null,
      WORKLOAD_LAUNCH_EXIT_CODES.refused,
    );
  }
}

/**
 * Full owning entry; stdout/stderr belong exclusively to the binary payload. It only reads
 * the arguments and records the result document; the decisions live in the
 * `run-workload-launch-*` modules, which in-process tests drive without a supervisor.
 */
export async function runNodeWorkloadLaunch(args: string[]): Promise<number> {
  if (args.length === 1 && args[0] === '--describe') {
    console.log(JSON.stringify(describeLaunchProtocol()));
    return 0;
  }
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h'))
    throw new NodeCliUsageError(args[0], LAUNCH_OPTIONS, true);
  const { requestFile, resultFile } = launchArgumentsOrUsage(args);
  const result = await launchResult(requestFile);
  await writeFileAtomic(
    resultFile,
    `${JSON.stringify(WorkloadLaunchResultSchema.parse(result))}\n`,
    { mode: 0o600, durability: 'directory' },
  );
  return launchExitCode(result);
}

if (import.meta.main)
  await runNodeCommandMain('node-workload-run', () =>
    runNodeWorkloadLaunch(Bun.argv.slice(2)),
  );
