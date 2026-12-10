import path from 'node:path';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { ReleaseInvocationPointerSchema } from '../engine/attempt.ts';
import { type ReleaseAttempt, ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import { readReleaseEvidence } from './outcome-read.ts';

export interface FailedReleaseOutcome {
  attempt: ReleaseAttempt;
  reportPaths: string[];
}

/** Correlated archive evidence; latest reports and another attempt never substitute for it. */
export async function readFailedReleaseOutcome(input: {
  config: ReleaseDeployConfig;
  sha: string;
  invocationId: string;
  ssh: string;
}): Promise<FailedReleaseOutcome> {
  const read = (evidence: string) =>
    readReleaseEvidence({
      config: input.config,
      evidence,
      mode: 'direct',
      ssh: input.ssh,
    });
  const pointerEvidence = path.posix.join(
    'state/runtime/invocations',
    `${input.invocationId}.json`,
  );
  const pointer = ReleaseInvocationPointerSchema.parse(await read(pointerEvidence));
  if (pointer.invocationId !== input.invocationId || pointer.sha !== input.sha)
    throw new Error('Failed outcome invocation identity mismatch');
  const attemptEvidence = path.posix.join('state/runtime/attempts', pointer.attemptFile);
  const attempt = ReleaseAttemptSchema.parse(await read(attemptEvidence));
  if (
    attempt.invocationId !== input.invocationId ||
    attempt.sha !== input.sha ||
    attempt.attemptId !== pointer.attemptId ||
    attempt.status !== 'failed' ||
    !attempt.finishedAt
  )
    throw new Error('Failed outcome attempt identity or terminal state mismatch');
  const root = releaseRuntimeRoot(input.config.project);
  return {
    attempt,
    reportPaths: [path.join(root, pointerEvidence), path.join(root, attemptEvidence)],
  };
}
