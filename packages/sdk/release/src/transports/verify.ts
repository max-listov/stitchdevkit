import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { GitShaSchema } from '../../../src/index.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { type ReleaseAttempt, ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import { childFailureText } from './child-failure-text.ts';
import { readReleaseEvidence } from './outcome-read.ts';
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
interface ServingReleaseVerificationExecution {
  readonly verification: ServingReleaseVerification;
  readonly invocationId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly attempt: ReleaseAttempt | null;
}

/**
 * Execute `verify` on the serving release and return both the public verification summary and the
 * correlated attempt / invocation metadata needed to conclude the release transition.
 */
export async function executeVerifyServingRelease(input: {
  config: ReleaseDeployConfig;
  executables?: { ssh?: string; scp?: string };
}): Promise<ServingReleaseVerificationExecution> {
  const { config } = input;
  const ssh = input.executables?.ssh ?? 'ssh';
  const invocationId = randomUUID();
  const startedAt = new Date().toISOString();
  const run = await runServingRunner({
    config,
    command: `verify --invocation-id ${invocationId}`,
    lock: true,
    purpose: 'verification',
    ...(input.executables ? { executables: input.executables } : {}),
  });
  const finishedAt = new Date().toISOString();
  const sha = run.sha;
  const stderrDetail =
    run.exitCode === 0 ? null : childFailureText(run.stderr, '') || null;
  const attemptEvidence = path.posix.join('state', config.project.attemptReportFile);
  let rawAttempt: unknown;
  let attemptReadError: string | null = null;
  try {
    rawAttempt = await readReleaseEvidence({
      config,
      ssh,
      mode: 'direct',
      evidence: attemptEvidence,
    });
  } catch (error) {
    if (run.exitCode === 0) throw error;
    attemptReadError = error instanceof Error ? error.message : String(error);
  }
  const attempt =
    attemptReadError === null ? ReleaseAttemptSchema.safeParse(rawAttempt) : null;
  const ours =
    attempt?.success &&
    attempt.data.command === 'verify' &&
    attempt.data.sha === sha &&
    attempt.data.invocationId === invocationId
      ? attempt.data
      : null;
  const verified = run.exitCode === 0 && ours?.status === 'verified';
  const failedAttempt = ours?.status === 'failed' ? ours : null;
  const verification = ServingReleaseVerificationSchema.parse({
    schema: 'release-serving-verification/v1',
    status: verified ? 'verified' : 'failed',
    sha,
    attemptId: verified ? (ours?.attemptId ?? null) : (failedAttempt?.attemptId ?? null),
    failureDetail: verified
      ? null
      : (failedAttempt?.failureDetail ??
        stderrDetail ??
        attemptReadError ??
        (run.exitCode !== 0
          ? `remote verify exited with code ${run.exitCode}`
          : 'the node wrote no verification attempt')),
  });
  return {
    verification,
    invocationId,
    startedAt,
    finishedAt,
    attempt: ours,
  };
}

export async function verifyServingRelease(input: {
  config: ReleaseDeployConfig;
  executables?: { ssh?: string; scp?: string };
}): Promise<ServingReleaseVerification> {
  return (await executeVerifyServingRelease(input)).verification;
}
