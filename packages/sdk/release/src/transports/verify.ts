import path from 'node:path';
import { z } from 'zod';
import { GitShaSchema } from '../../../src/index.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import { runServingRunner } from './serving-runner.ts';

const ServingReleaseVerificationSchema = z.strictObject({
  schema: z.literal('release-serving-verification/v1'),
  status: z.enum(['verified', 'failed']),
  sha: GitShaSchema,
  attemptId: z.string().min(1).nullable(),
  failureDetail: z.string().nullable(),
});
type ServingReleaseVerification = z.infer<typeof ServingReleaseVerificationSchema>;

/**
 * Prove the release the node serves and record it as serving — from the operator.
 *
 * A command can activate a release and then fail its verification: a probe the
 * operator fixes afterwards, an edge file that was missing. The release serves
 * traffic, the registry still names the one before it, and every surface that
 * reads the registry calls the node degraded. The engine's own recovery step
 * says to run the runner's `verify`, and the runner's `verify` does exactly
 * this — proves the serving release and publishes it. What was missing was a
 * way to run it: the operator had `--rollback` and nothing else, and the node
 * had no runner for a release whose command failed. This ships the runner the
 * way a cancel does, runs `verify` under the production lock every release
 * takes, and reads the attempt it wrote.
 */
export async function verifyServingRelease(input: {
  config: ReleaseDeployConfig;
  executables?: { ssh?: string; scp?: string };
}): Promise<ServingReleaseVerification> {
  const { config } = input;
  const ssh = input.executables?.ssh ?? 'ssh';
  const run = await runServingRunner({
    config,
    command: 'verify',
    lock: true,
    purpose: 'verification',
    ...(input.executables ? { executables: input.executables } : {}),
  });
  const sha = run.sha;
  const failureDetail = run.exitCode === 0 ? null : run.stderr.trim().slice(-2_000);
  const attemptPath = path.join(
    releaseRuntimeRoot(config.project),
    'state',
    config.project.attemptReportFile,
  );
  const attempt = ReleaseAttemptSchema.safeParse(
    JSON.parse(
      (
        await runStageCommand({
          command: ssh,
          args: [config.project.sshHost, buildRemoteShellCommand(['cat', attemptPath])],
          cwd: config.projectRoot,
          descendants: {
            leave:
              'an ssh ControlPersist master from the operator configuration serves the next connection',
          },
          timeoutMs: STAGE_QUERY_TIMEOUT_MS,
          output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
        })
      ).stdout,
    ),
  );
  const ours =
    attempt.success && attempt.data.command === 'verify' && attempt.data.sha === sha
      ? attempt.data
      : null;
  return ServingReleaseVerificationSchema.parse({
    schema: 'release-serving-verification/v1',
    status: failureDetail === null && ours?.status === 'verified' ? 'verified' : 'failed',
    sha,
    attemptId: ours?.attemptId ?? null,
    failureDetail:
      failureDetail ??
      (ours?.status === 'verified'
        ? null
        : (ours?.failureDetail ?? 'the node wrote no verification attempt')),
  });
}
