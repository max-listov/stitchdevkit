import path from 'node:path';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { ReleaseInvocationPointerSchema } from '../engine/attempt.ts';
import { runStageCommand } from '../engine/command.ts';
import { type ReleaseAttempt, ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import { targetSsh } from './target-ssh.ts';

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
  const root = path.join(releaseRuntimeRoot(input.config.project), 'state/runtime');
  const pointerPath = path.join(root, 'invocations', `${input.invocationId}.json`);
  const read = async (file: string): Promise<unknown> => {
    const remote = await targetSsh({
      ssh: input.ssh,
      target: input.config.project,
      remote: buildRemoteShellCommand(['cat', file]),
    });
    return JSON.parse(
      (
        await runStageCommand({
          command: remote.command,
          args: remote.args,
          cwd: input.config.projectRoot,
          timeoutMs: 10_000,
          descendants: remote.descendants,
          output: { capture: { maxBytes: 2 * 1024 * 1024 }, exit: 'require-zero' },
        })
      ).stdout,
    );
  };
  const pointer = ReleaseInvocationPointerSchema.parse(await read(pointerPath));
  if (pointer.invocationId !== input.invocationId || pointer.sha !== input.sha)
    throw new Error('Failed outcome invocation identity mismatch');
  const attemptPath = path.join(root, 'attempts', pointer.attemptFile);
  const attempt = ReleaseAttemptSchema.parse(await read(attemptPath));
  if (
    attempt.invocationId !== input.invocationId ||
    attempt.sha !== input.sha ||
    attempt.attemptId !== pointer.attemptId ||
    attempt.status !== 'failed' ||
    !attempt.finishedAt
  )
    throw new Error('Failed outcome attempt identity or terminal state mismatch');
  return { attempt, reportPaths: [pointerPath, attemptPath] };
}
