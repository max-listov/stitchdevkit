import { z } from 'zod';
import { canonicalJson, GitShaSchema } from '../../../src/index.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { ReleaseVerificationSchema } from '../engine/evidence-schema.ts';
import {
  ReleaseAttemptSchema,
  ReleaseLifecycleReceiptSchema,
} from '../engine/outcome-schema.ts';
import { ReleaseInvocationIdSchema } from '../engine/schema-core.ts';
import { releaseVerificationMismatch } from '../engine/verification-evidence.ts';
import { readOutcome, readReleaseAttemptArchive } from '../transports/outcome-read.ts';
import { bindRemoteDeploymentRuntime } from '../transports/repository.ts';

export const ReleaseTerminalResultRequestSchema = z.strictObject({
  sha: GitShaSchema,
  attemptId: z.uuid(),
  invocationId: ReleaseInvocationIdSchema,
  mode: z.enum(['direct', 'local']).default('direct'),
});
type ReleaseTerminalResultRequest = z.input<typeof ReleaseTerminalResultRequestSchema>;

/** Native completion evidence does not replace the original operator outcome. */
const VerifiedTerminalResultSchema = z
  .strictObject({
    schema: z.literal('release-terminal-result/v1'),
    status: z.literal('verified'),
    association: z.literal('receipt-bound'),
    sha: GitShaSchema,
    attemptId: z.uuid(),
    invocationId: ReleaseInvocationIdSchema,
    attempt: ReleaseAttemptSchema,
    receipt: ReleaseLifecycleReceiptSchema,
    verification: ReleaseVerificationSchema,
  })
  .superRefine((result, context) => {
    const issue = (message: string) => context.addIssue({ code: 'custom', message });
    for (const evidence of [result.attempt, result.receipt]) {
      if (
        evidence.sha !== result.sha ||
        evidence.attemptId !== result.attemptId ||
        evidence.invocationId !== result.invocationId
      )
        issue('terminal-result-identity-mismatch');
      if (evidence.status !== 'verified') issue('terminal-result-not-verified');
    }
    if (
      !result.attempt.finishedAt ||
      result.attempt.command !== result.receipt.command ||
      Date.parse(result.receipt.freshVerification.startedAt) <
        Date.parse(result.attempt.startedAt) ||
      Date.parse(result.receipt.freshVerification.finishedAt) >
        Date.parse(result.receipt.verifiedAt) ||
      Date.parse(result.receipt.verifiedAt) < Date.parse(result.attempt.startedAt) ||
      (result.attempt.finishedAt &&
        Date.parse(result.receipt.verifiedAt) > Date.parse(result.attempt.finishedAt))
    ) {
      issue('terminal-result-incomplete-attempt');
    }
    const keys: Array<keyof typeof result.attempt & keyof typeof result.receipt> = [
      'plan',
      'candidateDigest',
      'processActivation',
      'database',
      'freshVerification',
    ];
    for (const key of keys) {
      if (canonicalJson(result.attempt[key]) !== canonicalJson(result.receipt[key])) {
        issue(`terminal-result-attempt-receipt-mismatch: ${key}`);
      }
    }
    if (
      canonicalJson(result.receipt.verificationReport) !==
      canonicalJson(result.verification)
    ) {
      issue('terminal-result-report-association-mismatch');
    }
    const mismatch = releaseVerificationMismatch(result.receipt, result.verification);
    if (mismatch) issue(`terminal-result-verification-mismatch: ${mismatch}`);
  });
const FailedTerminalResultSchema = z
  .strictObject({
    schema: z.literal('release-terminal-result/v1'),
    status: z.literal('failed'),
    association: z.literal('failed-attempt'),
    sha: GitShaSchema,
    attemptId: z.uuid(),
    invocationId: ReleaseInvocationIdSchema,
    attempt: ReleaseAttemptSchema,
    receipt: z.null(),
    verification: z.null(),
  })
  .superRefine((result, context) => {
    const attempt = result.attempt;
    if (
      attempt.sha !== result.sha ||
      attempt.attemptId !== result.attemptId ||
      attempt.invocationId !== result.invocationId
    ) {
      context.addIssue({ code: 'custom', message: 'terminal-result-identity-mismatch' });
    }
    if (
      attempt.status !== 'failed' ||
      !attempt.finishedAt ||
      attempt.failureCount < 1 ||
      (attempt.finishedAt &&
        Date.parse(attempt.finishedAt) < Date.parse(attempt.startedAt))
    ) {
      context.addIssue({
        code: 'custom',
        message: 'terminal-result-incomplete-failed-attempt',
      });
    }
  });
export const ReleaseTerminalResultSchema = z.union([
  VerifiedTerminalResultSchema,
  FailedTerminalResultSchema,
  z
    .strictObject({
      schema: z.literal('release-terminal-result/v1'),
      status: z.literal('verified'),
      association: z.literal('rollback-attempt'),
      sha: GitShaSchema,
      attemptId: z.uuid(),
      invocationId: ReleaseInvocationIdSchema,
      attempt: ReleaseAttemptSchema,
      receipt: z.null(),
      verification: ReleaseVerificationSchema,
    })
    .superRefine((result, context) => {
      const { attempt } = result;
      const check = attempt.rollback?.verification;
      if (
        attempt.command !== 'rollback' ||
        attempt.status !== 'verified' ||
        attempt.sha !== result.sha ||
        attempt.attemptId !== result.attemptId ||
        attempt.invocationId !== result.invocationId ||
        check?.status !== 'verified' ||
        canonicalJson(check.report) !== canonicalJson(result.verification)
      )
        context.addIssue({
          code: 'custom',
          message: 'terminal-rollback-evidence-mismatch',
        });
    }),
]);
type ReleaseTerminalResult = z.infer<typeof ReleaseTerminalResultSchema>;

/** Read exact retained facts without a launcher, verification, hooks or writes. */
export async function readReleaseTerminalResult(input: {
  config: ReleaseDeployConfig;
  request: ReleaseTerminalResultRequest;
  executables?: { ssh?: string };
}): Promise<ReleaseTerminalResult> {
  const request = ReleaseTerminalResultRequestSchema.parse(input.request);
  const ssh = input.executables?.ssh ?? 'ssh';
  const context = {
    config:
      request.mode === 'direct'
        ? await bindRemoteDeploymentRuntime(input.config, ssh)
        : input.config,
    ...request,
    ssh,
  };
  const attempt = await readReleaseAttemptArchive(context);
  if (attempt.status === 'failed')
    return ReleaseTerminalResultSchema.parse({
      schema: 'release-terminal-result/v1',
      status: 'failed',
      association: 'failed-attempt',
      sha: request.sha,
      attemptId: request.attemptId,
      invocationId: request.invocationId,
      attempt,
      receipt: null,
      verification: null,
    });
  if (attempt.command === 'rollback') {
    if (attempt.rollback?.verification.status !== 'verified')
      throw new Error('rollback-terminal-attempt-unavailable');
    return ReleaseTerminalResultSchema.parse({
      schema: 'release-terminal-result/v1',
      status: 'verified',
      association: 'rollback-attempt',
      sha: request.sha,
      attemptId: request.attemptId,
      invocationId: request.invocationId,
      attempt,
      receipt: null,
      verification: attempt.rollback.verification.report,
    });
  }
  const outcome = await readOutcome(context);
  return ReleaseTerminalResultSchema.parse({
    schema: 'release-terminal-result/v1',
    status: 'verified',
    association: 'receipt-bound',
    sha: request.sha,
    attemptId: request.attemptId,
    invocationId: request.invocationId,
    attempt,
    receipt: outcome.receipt,
    verification: outcome.verification,
  });
}

export const RELEASE_TERMINAL_RESULT_USAGE =
  'Usage: deploy result --sha <40-hex SHA> --attempt <UUID> --invocation-id <UUID> [--direct|--local] [--json] [--progress-file <file>]';

export function parseReleaseTerminalResultArguments(args: string[]) {
  const fields: Record<string, string> = {};
  let json = false;
  let progressFile: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === '--direct' || flag === '--local') {
      if (fields.mode !== undefined) throw new Error('Duplicate result transport option');
      fields.mode = flag === '--local' ? 'local' : 'direct';
      continue;
    }
    if (flag === '--json') {
      if (json) throw new Error('Duplicate result option: --json');
      json = true;
      continue;
    }
    if (flag === '--progress-file') {
      const value = args[++index];
      if (!value || value.startsWith('--') || progressFile !== undefined)
        throw new Error(RELEASE_TERMINAL_RESULT_USAGE);
      progressFile = value;
      continue;
    }
    const key =
      flag === '--sha'
        ? 'sha'
        : flag === '--attempt'
          ? 'attemptId'
          : flag === '--invocation-id'
            ? 'invocationId'
            : null;
    const value = args[++index];
    if (!key || !value || value.startsWith('--') || fields[key] !== undefined) {
      throw new Error(RELEASE_TERMINAL_RESULT_USAGE);
    }
    fields[key] = value;
  }
  return {
    request: ReleaseTerminalResultRequestSchema.parse(fields),
    json,
    ...(progressFile ? { progressFile } : {}),
  };
}

export function formatReleaseTerminalResult(result: ReleaseTerminalResult): string {
  if (result.status === 'failed')
    return [
      `✗ Native release failed · ${result.sha}`,
      `  attempt ${result.attemptId} · invocation ${result.invocationId}`,
      `  stage ${result.attempt.stage} · ${result.attempt.failureDetail ?? 'Failure detail unavailable in this historical attempt'}`,
      `  availability ${result.attempt.availability.status}${'sampleCount' in result.attempt.availability ? ` · ${result.attempt.availability.sampleCount} samples` : ''}`,
      ...result.attempt.recoverySteps.map((step) => `  recovery ${step}`),
      '  Original failed attempt retained; no release operation was replayed.',
    ].join('\n');
  return [
    `✓ Native release verified · ${result.sha}`,
    `  attempt ${result.attemptId} · invocation ${result.invocationId}`,
    `  evidence ${result.association} · ${result.receipt?.verifiedAt ?? result.verification.verifiedAt}`,
    `  verify-ops ${result.verification.operations
      .map((operation) => `${operation.id}=${(operation.durationMs / 1000).toFixed(1)}s`)
      .join(' · ')}`,
    '  Original operator outcome is retained; no release operation was replayed.',
  ].join('\n');
}
