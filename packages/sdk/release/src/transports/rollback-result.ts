import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  type ReleaseCommandResult,
  ReleaseCommandResultSchema,
} from '../release/result-schema.ts';
import { buildDeployTimingBreakdown } from '../release/verified-release-event-contract.ts';
import { readReleaseAttemptArchive, releaseAttemptArchivePath } from './outcome-read.ts';
import type { RollbackRequest } from './rollback-contract.ts';

export async function readRollbackCommandResult(input: {
  config: ReleaseDeployConfig;
  request: RollbackRequest;
  ssh: string;
  startedAt: Date;
}): Promise<ReleaseCommandResult> {
  const { config, request } = input;
  const attempt = await readReleaseAttemptArchive({
    config,
    ...request,
    ssh: input.ssh,
    mode: 'direct',
  });
  if (
    attempt.command !== 'rollback' ||
    !attempt.rollback ||
    !attempt.finishedAt ||
    (attempt.status !== 'verified' && attempt.status !== 'failed')
  )
    throw new Error('rollback-terminal-attempt-unavailable');
  const verification =
    attempt.rollback.verification.status === 'verified'
      ? attempt.rollback.verification.report
      : null;
  const root = releaseRuntimeRoot(config.project);
  return ReleaseCommandResultSchema.parse({
    schemaVersion: 4,
    command: 'rollback',
    status: attempt.status === 'verified' ? 'succeeded' : 'failed',
    sha: request.sha,
    transport: 'direct',
    runId: attempt.attemptId,
    attemptId: attempt.attemptId,
    invocationId: request.invocationId,
    ...((attempt.actor ?? request.actor)
      ? { actor: attempt.actor ?? request.actor }
      : {}),
    ...(attempt.attemptNumber !== undefined
      ? { attemptNumber: attempt.attemptNumber }
      : {}),
    timing: buildDeployTimingBreakdown({
      stages: attempt.stages,
      freshVerificationDurationMs: attempt.freshVerification?.durationMs ?? 0,
      prepareOperations: attempt.prepareOperations,
      gateEvidence: attempt.gateEvidence,
    }),
    observation: attempt.observation,
    invocationIndexFailure: attempt.invocationIndexFailure,
    observationFailure: attempt.observationFailure,
    startedAt: input.startedAt.toISOString(),
    finishedAt: attempt.finishedAt,
    durationMs: Math.max(0, Date.parse(attempt.finishedAt) - input.startedAt.getTime()),
    orchestration: [],
    unattributedOrchestration: [],
    plannedStages: attempt.plannedStages,
    stages: attempt.stages,
    cleanup: attempt.cleanup,
    rollback: {
      ...attempt.rollback,
      currentSha: attempt.currentSha,
      previousSha: attempt.previousSha,
    },
    freshVerification: attempt.freshVerification,
    verificationOperations: verification?.operations ?? [],
    activationOperations: attempt.processActivation?.operations ?? [],
    plan: attempt.plan,
    database: attempt.database,
    candidate: null,
    processActions: attempt.processActivation?.actions ?? {},
    processDecisions: attempt.processActivation?.decisions ?? {},
    processActivation: attempt.processActivation,
    runtimePublication: attempt.runtimePublication,
    serviceAvailability: attempt.availability,
    publication: null,
    probes: verification?.probes ?? {},
    reportPaths: [
      releaseAttemptArchivePath(root, request),
      releaseAttemptArchivePath(root, {
        sha: request.sha,
        attemptId: attempt.rollback.retainedAttemptId,
      }),
    ],
    slo: null,
    prepareCache: attempt.prepareCache,
    recovery: attempt.recovery,
    recoveryReasons: attempt.recoveryReasons,
    recoverySteps: attempt.recoverySteps,
    failure:
      attempt.status === 'failed'
        ? {
            kind: attempt.failureKind ?? 'rollback-failed',
            detail: attempt.failureDetail ?? 'The retained rollback attempt failed.',
            stage: attempt.stage,
          }
        : null,
  });
}
