import path from 'node:path';
import { z } from 'zod';
import type { NodeRunWorkloadOutcome } from '../workload.ts';
import {
  describeRunWorkloadFailure,
  RunWorkloadError,
  runWorkloadFailureCode,
} from './errors.ts';
import {
  WorkloadLaunchRequestSchema,
  type WorkloadLaunchResult,
  WorkloadLaunchResultSchema,
} from './launch-contract.ts';

/** A refused launch and a launcher failure; any other code is the payload's own. */
export const WORKLOAD_LAUNCH_EXIT_CODES: { readonly refused: 125; readonly failed: 126 } =
  {
    refused: 125,
    failed: 126,
  };

/** What `--describe` prints: the protocol of this launcher, with the schemas of both documents. */
export function describeLaunchProtocol() {
  const request: Record<string, unknown> = z.toJSONSchema(WorkloadLaunchRequestSchema);
  const result: Record<string, unknown> = z.toJSONSchema(WorkloadLaunchResultSchema);
  return {
    schema: 'node-workload-protocol/v1',
    command: 'node-workload-run',
    platform: 'linux',
    mode: 'disposable',
    input: 'binary-stdin-until-eof',
    supportedIo: ['finite'],
    output: 'binary-stdout-stderr',
    supervisor: 'direct-parent-process-instance',
    cancellation: ['SIGTERM', 'SIGINT'],
    exitCodes: WORKLOAD_LAUNCH_EXIT_CODES,
    request,
    result,
  };
}

/**
 * The two absolute, distinct file names of `--request <file> --result <file>`.
 * A relative path or the same file for both is refused: the result must never overwrite the
 * request it answers.
 */
export function parseLaunchArguments(args: readonly string[]): {
  requestFile: string;
  resultFile: string;
} {
  const [requestFlag, requestFile, resultFlag, resultFile] = args;
  if (
    args.length !== 4 ||
    requestFlag !== '--request' ||
    resultFlag !== '--result' ||
    !requestFile?.startsWith('/') ||
    !resultFile?.startsWith('/') ||
    path.resolve(requestFile) === path.resolve(resultFile)
  )
    throw new RunWorkloadError('run-workload-launch-argument-invalid');
  return { requestFile, resultFile };
}

/** A launch that stopped on an error: the named code when the error has one, otherwise the generic failure. */
export function failedLaunchResult(error: unknown): WorkloadLaunchResult {
  return {
    schema: 'node-workload-result/v1',
    status: 'failed',
    reason: runWorkloadFailureCode(error) ?? 'run-workload-failed',
    detail: describeRunWorkloadFailure(error),
  };
}

/**
 * The launch result of a workload outcome. A refusal passes through whole; a completed run
 * drops the payload bytes (they went to stdout and stderr) and reports `failures` only when
 * the guard recorded some.
 */
export function launchResultOf(outcome: NodeRunWorkloadOutcome): WorkloadLaunchResult {
  if (outcome.status === 'refused')
    return {
      schema: 'node-workload-result/v1',
      status: outcome.status,
      reason: outcome.reason,
      detail: outcome.detail,
    };
  return {
    schema: 'node-workload-result/v1',
    status: outcome.status,
    admissionId: outcome.admissionId,
    ...(outcome.budget ? { budget: outcome.budget } : {}),
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    reason: outcome.reason,
    ...(outcome.failures ? { failures: outcome.failures } : {}),
  };
}

/** The exit code of the launcher: 125 for a refusal, 126 for a failure, otherwise the payload's code (1 for a signal death). */
export function launchExitCode(result: WorkloadLaunchResult): number {
  if (result.status === 'refused') return WORKLOAD_LAUNCH_EXIT_CODES.refused;
  if (result.status === 'failed') return WORKLOAD_LAUNCH_EXIT_CODES.failed;
  return result.exitCode ?? 1;
}
