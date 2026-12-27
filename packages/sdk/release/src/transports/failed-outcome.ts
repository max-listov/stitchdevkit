import path from 'node:path';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { ReleaseInvocationPointerSchema } from '../engine/attempt.ts';
import { type ReleaseAttempt, ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import { readReleaseEvidence } from './outcome-read.ts';
import type { DeployMode } from './schemas.ts';

export interface FailedReleaseOutcome {
  attempt: ReleaseAttempt;
  reportPaths: string[];
}

/**
 * Correlated archive evidence; latest reports and another attempt never substitute for it. A local
 * release that names none was refused before the engine admitted it, and answers `undefined`.
 */
export async function readFailedReleaseOutcome(input: {
  config: ReleaseDeployConfig;
  sha: string;
  invocationId: string;
  mode: DeployMode;
  ssh: string;
}): Promise<FailedReleaseOutcome | undefined> {
  const read = (evidence: string, optional = false) =>
    readReleaseEvidence({
      config: input.config,
      evidence,
      mode: input.mode,
      ssh: input.ssh,
      optional,
    });
  const pointerEvidence = path.posix.join(
    'state/runtime/invocations',
    `${input.invocationId}.json`,
  );
  const named = await read(pointerEvidence, input.mode === 'local');
  if (named === null) return undefined;
  const pointer = ReleaseInvocationPointerSchema.parse(named);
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
