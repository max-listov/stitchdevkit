import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import type { ReleaseAttemptNumber } from '../../../src/release-observability.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import {
  describeAttemptFailure,
  failureKind,
  parseCorrelatedReleaseInvocationPointer,
  writeReleaseAttempt,
  writeReleaseInvocationPointer,
} from '../engine/attempt.ts';
import {
  ActiveReleaseControlSchema,
  assertReleaseNotCancelled,
  clearActiveReleaseControl,
  clearManualRollbackControl,
  openManualRollbackControl,
  writeActiveReleaseControl,
} from '../engine/control.ts';
import {
  inspectCurrentRelease,
  resolveCurrentVerificationOptions,
} from '../engine/current-verification.ts';
import {
  createReleaseLayout,
  getActiveReleaseSha,
  type ReleaseLayout,
} from '../engine/layout.ts';
import { resolveExistingReleaseRuntimeProject } from '../engine/node-binding.ts';
import { ReleaseOptionsSchema } from '../engine/options-schema.ts';
import type { ReleaseAttempt } from '../engine/outcome-schema.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../engine/owned-release-paths.ts';
import { resolveNextDeployAttemptNumber } from '../engine/run/attempt-number.ts';
import { assertCanonicalRuntimeRoot } from '../engine/runtime-root-canonical.ts';
import { nodeObservationStateRootForContext } from '../host-apps/paths.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import { appendDeploymentJournalEvent } from '../node/observation/deployment-journal-append.ts';
import { assertObservationJournalFollowed } from '../node/observation/journal-regression-read.ts';
import { createNodeReleaseLifecycleBinding } from '../node/release/lifecycle-notifier.ts';
import { projectLifecycleEventFromAttempt } from '../release/lifecycle-events.ts';
import { deliverReleaseLifecycleNotification } from '../release/lifecycle-notification.ts';
import {
  parseSealedReleaseIdentity,
  rollbackIdentityRefusal,
} from '../release/sealed-identity.ts';
import {
  ROLLBACK_ANSWER_FILE,
  ROLLBACK_STAGE_FILE,
  RollbackExitSchema,
  type RollbackNodeAnswer,
  type RollbackRequest,
  RollbackRequestSchema,
  RollbackStageSchema,
} from '../transports/rollback-contract.ts';
import { latestAttempt, readRetainedRollback } from './retained-rollback.ts';
import type { RunnerCommand } from './runner-command.ts';
import {
  readReleaseNodeContext,
  readReleaseNodeContextArguments,
  readRunnerProcessMode,
} from './runner-node-context.ts';

type RollbackJournal = {
  stateRoot: string | null;
  binding: ReturnType<typeof createNodeReleaseLifecycleBinding> | null;
};

async function refusedRollbackIdentity(layout: ReleaseLayout, request: RollbackRequest) {
  const identity = async (sha: string) => {
    const source = await readTextOrNull(
      path.join(layout.releasesRoot, sha, RUNTIME_MANIFEST_RELATIVE_PATH),
    );
    return source === null ? null : parseSealedReleaseIdentity(source);
  };
  const [target, serving] = await Promise.all([
    identity(request.sha),
    identity(request.previousSha),
  ]);
  return rollbackIdentityRefusal({ targetSha: request.sha, target, serving });
}

async function recordOperatorAttempt(
  layout: ReleaseLayout,
  journal: RollbackJournal,
  attempt: ReleaseAttempt,
): Promise<void> {
  const archive = path.join(
    layout.attemptsRoot,
    `${attempt.sha}-${attempt.attemptId}.json`,
  );
  const targets = { latest: layout.attemptReportPath, archive };
  await writeReleaseAttempt(targets, attempt);
  try {
    await writeReleaseInvocationPointer(
      path.join(layout.invocationsRoot, `${attempt.invocationId}.json`),
      attempt,
    );
  } catch (error) {
    attempt.invocationIndexFailure = {
      detail: describeAttemptFailure(error),
      observedAt: new Date().toISOString(),
    };
  }
  const event = projectLifecycleEventFromAttempt(attempt, archive);
  if (event) {
    try {
      const delivery = await appendDeploymentJournalEvent({
        runtimeRoot: layout.runtimeRoot,
        identity: event.observation,
        stateRoot: journal.stateRoot,
        event,
      });
      if (delivery.status === 'journal-regressed' || delivery.registration === 'conflict')
        throw new Error('rollback-observation-journal-unavailable');
      attempt.lifecycleNotification = await deliverReleaseLifecycleNotification({
        notify: journal.binding?.notifier,
        topic: journal.binding?.topic,
        record: delivery.record,
      });
    } catch (error) {
      attempt.observationFailure = {
        detail: describeAttemptFailure(error),
        observedAt: new Date().toISOString(),
      };
    }
  }
  if (attempt.invocationIndexFailure || attempt.observationFailure || journal.binding)
    await writeReleaseAttempt(targets, attempt);
}

function operatorAttempt(
  request: RollbackRequest,
  retained: ReleaseAttempt,
  observation: ReleaseAttempt['observation'],
  attemptNumber: ReleaseAttemptNumber | undefined,
): ReleaseAttempt {
  const switched = retained.status === 'verified';
  const {
    actor: _retainedActor,
    attemptNumber: _retainedAttemptNumber,
    operatorTiming: _retainedOperatorTiming,
    ...rest
  } = retained;
  return {
    ...rest,
    attemptId: request.attemptId,
    invocationId: request.invocationId,
    ...(request.actor ? { actor: request.actor } : {}),
    ...(attemptNumber !== undefined ? { attemptNumber } : {}),
    database: {
      ...retained.database,
      migrations: { status: 'not-applicable', reason: 'rollback' },
    },
    observation,
    status: switched ? 'running' : 'failed',
    stage: switched ? 'verify' : retained.stage,
    finishedAt: switched ? null : retained.finishedAt,
    transitionAt: new Date().toISOString(),
    transitionOrdinal: Math.max(
      0,
      retained.plannedStages?.indexOf(switched ? 'verify' : retained.stage) ?? 0,
    ),
    rollback: {
      retainedAttemptId: retained.attemptId,
      verification: { status: switched ? 'pending' : 'not-run' },
    },
    freshVerification: null,
    logArtifacts: [],
    lifecycleNotification: { delivery: 'not-configured', detail: null },
    invocationIndexFailure: null,
    observationFailure: null,
  };
}

async function checkRestoredRelease(input: {
  attempt: ReleaseAttempt;
  retainedAttemptId: string;
  layout: ReleaseLayout;
  options: ReturnType<typeof ReleaseOptionsSchema.parse>;
  journal: RollbackJournal;
}): Promise<void> {
  const { attempt, retainedAttemptId, layout, options, journal } = input;
  const control = await writeActiveReleaseControl(layout, {
    attemptId: attempt.attemptId,
    sha: attempt.sha,
    command: 'rollback',
    stage: 'verify',
    pid: process.pid,
    transportRunId: null,
    invocationId: options.invocationId ?? null,
    startedAt: attempt.startedAt,
  });
  try {
    await recordOperatorAttempt(layout, journal, attempt);
    const startedAt = new Date();
    const started = performance.now();
    try {
      await assertReleaseNotCancelled(layout, control);
      const verify = await resolveCurrentVerificationOptions(
        options.project,
        options.sha,
        options.processMode,
        undefined,
        {
          nodeStateRoot: options.nodeStateRoot,
          nodeProfileFile: options.nodeProfileFile,
        },
      );
      const report = await inspectCurrentRelease(verify, 'verification', false);
      attempt.currentSha = await getActiveReleaseSha(layout);
      if (attempt.currentSha !== options.sha)
        throw new Error(
          `rollback-serving-sha-changed: expected ${options.sha}, saw ${attempt.currentSha}`,
        );
      await assertReleaseNotCancelled(layout, control);
      attempt.status = 'verified';
      attempt.rollback = {
        retainedAttemptId,
        verification: { status: 'verified', report },
      };
      attempt.freshVerification = {
        sha: report.sha,
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - started),
      };
    } catch (error) {
      let detail = describeAttemptFailure(error);
      // tolerates: an unreadable current path. The verification failed and the serving SHA is unknown.
      attempt.currentSha = await getActiveReleaseSha(layout).catch(
        (readError: unknown) => {
          detail += ` · serving SHA unavailable: ${describeAttemptFailure(readError)}`;
          return null;
        },
      );
      attempt.status = 'failed';
      attempt.failureCount = 1;
      attempt.failureKind = failureKind(error);
      attempt.failureDetail = `rollback-current-verification-failed: ${detail}`;
      attempt.rollback = { retainedAttemptId, verification: { status: 'failed' } };
      attempt.recovery = 'manual-required';
      attempt.recoveryReasons = ['rollback-current-verification-failed'];
      attempt.recoverySteps = [
        'Inspect the serving SHA and the failed current probe. Run deploy verify to prove and record the serving release after correcting the failure.',
      ];
    }
    attempt.finishedAt = new Date().toISOString();
    attempt.transitionAt = attempt.finishedAt;
    if (attempt.status === 'verified' && attempt.plannedStages)
      attempt.transitionOrdinal = Math.max(0, attempt.plannedStages.length - 1);
    await recordOperatorAttempt(layout, journal, attempt);
  } finally {
    await clearActiveReleaseControl(layout, control);
  }
}

export const runManualRollback: RunnerCommand = async ({
  args,
  project: declared,
  capabilities,
}) => {
  const targetRoot = capabilities.targetRoot;
  const request = RollbackRequestSchema.parse(JSON.parse(args[1] ?? 'null'));
  const context = await readReleaseNodeContext(
    readReleaseNodeContextArguments(args),
    declared,
    targetRoot,
  );
  const project = await resolveExistingReleaseRuntimeProject(
    declared,
    context.nodeStateRoot,
  );
  const options = ReleaseOptionsSchema.parse({
    ...context,
    project,
    command: 'rollback',
    sha: request.sha,
    expectedCurrent: request.previousSha,
    invocationId: request.invocationId,
    processMode: readRunnerProcessMode(args),
  });
  const layout = createReleaseLayout(options);
  await assertCanonicalRuntimeRoot(layout.runtimeRoot);
  const observation = resolveReleaseObservationIdentity(project);
  const stateRoot =
    context.nodeStateRoot && context.nodeProfileFile
      ? nodeObservationStateRootForContext({
          stateRoot: context.nodeStateRoot,
          profileFile: context.nodeProfileFile,
          ...(targetRoot === undefined ? {} : { targetRoot }),
        })
      : null;
  const staging = path.dirname(Bun.main);
  const stageFile = path.join(staging, ROLLBACK_STAGE_FILE);
  const answer = async (verdict: RollbackNodeAnswer): Promise<void> =>
    writeFileAtomic(path.join(staging, ROLLBACK_ANSWER_FILE), JSON.stringify(verdict), {
      mode: 0o600,
    });

  if (args[2] === 'prepare') {
    if (observation && stateRoot)
      await assertObservationJournalFollowed({
        stateRoot,
        identity: observation,
        runtimeRoot: layout.runtimeRoot,
      });
    const pointer = await readTextOrNull(
      path.join(layout.invocationsRoot, `${request.invocationId}.json`),
    );
    if (pointer !== null) {
      const existing = parseCorrelatedReleaseInvocationPointer(
        JSON.parse(pointer),
        request,
      );
      return answer({ status: 'already-recorded', attemptId: existing.attemptId });
    }
    const serving = await getActiveReleaseSha(layout);
    if (serving !== request.previousSha)
      return answer({
        status: 'refused',
        detail: `rollback-serving-sha-changed: expected ${request.previousSha}, saw ${serving}`,
      });
    const refusal = await refusedRollbackIdentity(layout, request);
    if (refusal) return answer({ status: 'refused', detail: refusal });
    const startedAt = new Date().toISOString();
    await openManualRollbackControl(layout, {
      ...request,
      pid: ActiveReleaseControlSchema.shape.pid.parse(Number(args[3])),
      startedAt,
    });
    await writeFileAtomic(
      stageFile,
      JSON.stringify(
        RollbackStageSchema.parse({
          request,
          previousAttemptId: (await latestAttempt(layout))?.attemptId ?? null,
          startedAt,
        }),
      ),
      { replace: false, mode: 0o600 },
    );
    return;
  }
  if (args[2] !== 'finish') throw new Error('manual-rollback requires prepare or finish');
  const stage = RollbackStageSchema.parse(await Bun.file(stageFile).json());
  if (canonicalJson(stage.request) !== canonicalJson(request))
    throw new Error('rollback-stage-request-mismatch');
  try {
    const exitCode = RollbackExitSchema.parse(args[3]);
    const retained = await readRetainedRollback(layout, stage, exitCode);
    if (!retained)
      return answer({
        status: 'refused',
        detail: `The rollback activation exited ${exitCode} before recording an attempt. See the runner diagnostics.`,
      });
    const attemptNumber = await resolveNextDeployAttemptNumber({
      runtimeRoot: layout.runtimeRoot,
      operation: 'rollback',
      currentInvocationId: request.invocationId,
    });
    const attempt = operatorAttempt(request, retained, observation, attemptNumber);
    const binding = context.nodeProfileFile
      ? createNodeReleaseLifecycleBinding(
          await readHostAppsProfile({ profileFile: context.nodeProfileFile }),
        )
      : null;
    const journal = { stateRoot, binding };
    try {
      if (attempt.status === 'failed')
        await recordOperatorAttempt(layout, journal, attempt);
      else
        await checkRestoredRelease({
          attempt,
          retainedAttemptId: retained.attemptId,
          layout,
          options,
          journal,
        });
    } finally {
      await binding?.close();
    }
    await answer({ status: 'recorded', attemptId: attempt.attemptId });
  } finally {
    await clearManualRollbackControl(layout, request.attemptId);
  }
};
