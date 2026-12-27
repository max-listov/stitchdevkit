import type { Actor } from '../../../src/actor.ts';
import type { TargetBindingStrategy } from '../../../src/release-availability.ts';
import type {
  ReleaseAttemptNumber,
  ReleaseTimingBreakdown,
} from '../../../src/release-observability.ts';
import { suggestNextCommand } from '../cli/errors.ts';
import {
  attachFailedRoleLogs,
  formatFailedRoleLogTails,
  readAttachedFailedRoleLogs,
} from '../cli/failed-role-logs.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { ReleaseInvocationFailure } from '../transports/invocation-failure.ts';
import { LauncherObservationError } from '../transports/launcher-observation.ts';
import { wrapReleaseCanonicalJsonError } from './canonical-json-refusal.ts';
import { describeGateMeasurements } from './gate-summary.ts';
import {
  type MirrorOutcome,
  type ReleaseCommandResult,
  ReleaseCommandResultSchema,
} from './result-schema.ts';
import { describePrepareCacheDecision, describeReleaseSlo } from './slo.ts';
import { buildDeployTimingBreakdown } from './verified-release-event-contract.ts';

/**
 * A fail-open observer whose work did not happen is part of the release's result, not
 * only of its JSON. A transition that never reached the application is why the operator's
 * notification is missing, and this is the line that says so; it is printed on a successful
 * release and on a failed one. `not-declared` stays silent — a project without a declared
 * transition has nothing to deliver — and `delivered`/`replayed` are the expected case.
 */
function describeObservers(result: ReleaseCommandResult): string[] {
  const transition = result.observers?.transition;
  return [
    ...(transition?.status === 'failed'
      ? [`  transition  failed: ${transition.detail ?? 'unknown'}`]
      : []),
    ...describeJournalRecord(result),
  ];
}

/**
 * The line a release refused before production owes its operator when its deployment's journal
 * does not hold it yet; silent when the journal does, or when nothing is observed.
 */
export function describeJournalRecord(result: ReleaseCommandResult): string[] {
  return result.journalRecord?.status === 'failed'
    ? [`  journal     not recorded: ${result.journalRecord.detail ?? 'unknown'}`]
    : [];
}

/** Operations shorter than this are not worth a place on the operator's line; the receipt keeps all. */
const STAGE_OPERATION_SAID_FROM_MS = 1_000;

/**
 * Per stage: what its commands waited for a build slot, its named operations of a second or more,
 * and the time nothing named was running. A stage with none of the three says nothing.
 */
function stageAccountingLines(stages: ReleaseCommandResult['stages']): string[] {
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  return stages.flatMap((stage) => {
    const parts = [
      ...(stage.commandWaitMs > 0 ? [`queued=${seconds(stage.commandWaitMs)}`] : []),
      ...stage.operations
        .filter((operation) => operation.durationMs >= STAGE_OPERATION_SAID_FROM_MS)
        .map((operation) => `${operation.id}=${seconds(operation.durationMs)}`),
      ...(stage.unaccountedMs >= STAGE_OPERATION_SAID_FROM_MS
        ? [`unnamed=${seconds(stage.unaccountedMs)}`]
        : []),
    ];
    return parts.length
      ? [`  ${`${stage.id}-time`.padEnd(11)} ${parts.join(' · ')}`]
      : [];
  });
}

/**
 * True when the failed run already left or restored the previous generation serving with no
 * manual recovery requirement or possible database mutation, so suggesting `devkit rollback`
 * would ask the operator to roll back work that is already undone or never switched.
 */
function isPreviousGenerationServing(result: ReleaseCommandResult): boolean {
  if (result.recovery === 'rolled-back') return true;
  if (
    result.recovery === 'manual-required' ||
    result.recovery === 'unavailable' ||
    result.database?.mutationPossible === true
  ) {
    return false;
  }
  if (result.processActivation?.servingGeneration === 'previous') return true;
  if (result.recovery === 'not-needed') {
    if (result.failure?.stage === 'activate' && result.processActivation === null) {
      return true;
    }
    const progress = result.processActivation?.progress;
    return (
      progress?.candidateStart === 'not-attempted' &&
      progress.predecessorStop === 'not-attempted' &&
      progress.currentSwitch === 'not-attempted'
    );
  }
  return false;
}

export function formatReleaseResult(result: ReleaseCommandResult): string {
  if (result.status === 'failed' || result.status === 'rejected') {
    const detail = result.failure?.detail ?? 'unknown failure';
    const engineDetail = result.failure?.engineDetail ?? null;
    /*
     * The refusal's code is the head of its words (`release-content-summary-missing: …`); the
     * failure's `kind` says only that a command failed, and taken for the code it sent every
     * refusal to `devkit deploy --help`.
     */
    const failureError = new Error(engineDetail ?? detail);
    if (result.failure?.failedRoleLogs && result.failure.failedRoleLogs.length > 0) {
      attachFailedRoleLogs(failureError, result.failure.failedRoleLogs);
    }
    const environment = result.observation?.environment;
    const deployAgain =
      environment && environment !== 'production'
        ? `devkit deploy -e ${environment}`
        : 'devkit deploy';
    const suggested = suggestNextCommand(result.command, failureError);
    const previousServing = isPreviousGenerationServing(result);
    const fallbackDeploy =
      suggested !== 'devkit rollback' && suggested !== `devkit ${result.command} --help`
        ? suggested
        : deployAgain;
    /* A release that serves and failed only its fresh verification is proven again, not undone. */
    const nextHint =
      suggested === 'devkit deploy verify'
        ? environment && environment !== 'production'
          ? `devkit deploy verify -e ${environment}`
          : suggested
        : result.failure?.stage === 'verify' || result.failure?.stage === 'activate'
          ? result.previousSha === null || previousServing
            ? fallbackDeploy
            : 'devkit rollback'
          : suggested === 'devkit rollback' && previousServing
            ? deployAgain
            : suggested;
    return [
      `✗ deploy failed: ${detail}`,
      ...(engineDetail
        ? [
            `  reason      ${result.failure?.stage ? `${result.failure.stage}: ` : ''}${engineDetail}`,
          ]
        : []),
      ...(result.processActivation?.progress
        ? [
            `  candidate start ${result.processActivation.progress.candidateStart} · current switch ${result.processActivation.progress.currentSwitch}`,
          ]
        : []),
      describeServiceAvailability(result.serviceAvailability, result.processActivation),
      ...(result.recoveryReasons?.length
        ? [`  recovery    ${result.recoveryReasons.join(', ')}`]
        : []),
      ...(result.recoverySteps ?? []).map((step) => `  recovery    ${step}`),
      ...formatFailedRoleLogTails(result.failure?.failedRoleLogs ?? []),
      ...describeObservers(result),
      `Next: ${nextHint}`,
    ].join('\n');
  }
  if (result.status === 'no-op') {
    return `✓ ${result.sha.slice(0, 7)} has no production impact`;
  }
  const scope = result.plan?.components.join(',') || 'full';
  const probeCount = Object.values(result.probes).filter(
    (status) => status === 'passed',
  ).length;
  const lines = [
    `✓ deployed ${result.sha.slice(0, 7)}`,
    ...(result.snapshot
      ? [
          `  snapshot    of ${result.snapshot.branch}@${result.snapshot.baseSha.slice(0, 7)} on ${(result.snapshot.parentSha ?? result.snapshot.baseSha).slice(0, 7)} + uncommitted changes`,
        ]
      : []),
    ...(result.workspace
      ? [
          `  workspace   ${result.workspace.status} (${result.workspace.detail.statusLineCount} change(s)${result.workspace.detail.statusLines[0] ? ` · ${result.workspace.detail.statusLines[0]}` : ''}${result.workspace.detail.stderr ? ` · ${result.workspace.detail.stderr}` : ''})`,
        ]
      : []),
    `  scope       ${scope}`,
    ...(result.database
      ? [
          `  database    ${result.database.strategy}${result.database.maintenance?.interruptionMs === null || result.database.maintenance?.interruptionMs === undefined ? '' : ` · maintenance ${(result.database.maintenance.interruptionMs / 1000).toFixed(3)}s`}`,
        ]
      : []),
    `  local       ${result.orchestration.map((stage) => `${stage.id}=${(stage.durationMs / 1000).toFixed(1)}s`).join(' · ')}`,
    ...result.orchestration.flatMap((stage) =>
      stage.id === 'source-gates' && stage.operations?.length
        ? [
            `  source-ops  ${stage.operations.map((operation) => `${operation.id}=${(operation.durationMs / 1000).toFixed(3)}s (${operation.status}${operation.detail ? `: ${operation.detail}` : ''})`).join(' · ')}`,
          ]
        : [],
    ),
    ...result.orchestration.flatMap((stage) =>
      describeGateMeasurements(stage.gates ?? []),
    ),
    `  remote      ${result.stages.map((stage) => `${stage.id}=${(stage.durationMs / 1000).toFixed(1)}s`).join(' · ')}`,
    `  activate-ops ${result.activationOperations.map((operation) => `${operation.id}=${(operation.durationMs / 1000).toFixed(1)}s`).join(' · ')}`,
    `  parallel    cleanup=${((result.stages.find((stage) => stage.id === 'cleanup')?.durationMs ?? 0) / 1000).toFixed(1)}s · fresh-verify=${((result.freshVerification?.durationMs ?? 0) / 1000).toFixed(1)}s`,
    ...(result.cleanup
      ? [
          `  cleanup     ${result.cleanup.operations.map((operation) => `${operation.id}=${(operation.durationMs / 1000).toFixed(1)}s`).join(' · ')}`,
        ]
      : []),
    ...(result.processActivation?.cleanupFailure
      ? [
          `  standby     cleanup failed (serving release unaffected): ${result.processActivation.cleanupFailure}`,
        ]
      : []),
    ...(result.slowestCommands.length > 0
      ? [
          `  slowest     ${result.slowestCommands.map((entry) => `${entry.command.split(' ').slice(0, 4).join(' ')}=${(entry.durationMs / 1000).toFixed(1)}s${entry.waitMs > 0 ? ` (+${(entry.waitMs / 1000).toFixed(1)}s queued)` : ''}`).join(' · ')}`,
        ]
      : []),
    ...stageAccountingLines(result.stages),
    ...(result.prepareCache ? [describePrepareCacheDecision(result.prepareCache)] : []),
    ...(result.publication?.publishDeferred
      ? [`  publication deferred (${result.publication.targetRef})`]
      : []),
    ...(result.publication?.status === 'no-remote'
      ? [
          '  publication none: the repository names no origin, the node alone keeps the source',
        ]
      : []),
    `  verify      ${probeCount}/${Object.keys(result.probes).length} passed`,
    `  verify-ops  ${result.verificationOperations.map((operation) => `${operation.id}=${(operation.durationMs / 1000).toFixed(1)}s`).join(' · ')}`,
    ...(result.unattributedOrchestration.length > 0
      ? [
          `  unattributed ${result.unattributedOrchestration.map((interval) => `${(interval.durationMs / 1000).toFixed(3)}s`).join(' · ')}`,
        ]
      : []),
    describeServiceAvailability(result.serviceAvailability, result.processActivation),
    ...describeObservers(result),
    `  total       ${(result.durationMs / 1000).toFixed(1)}s`,
    ...(result.slo ? [describeReleaseSlo(result.slo)] : []),
  ];
  return lines.join('\n');
}

/**
 * What the visitor saw, said as the bound it actually is.
 *
 * A failed sample owns the half-open interval until the next one, because the
 * moment of recovery was never observed — so the sum is an upper bound, and
 * nothing shorter than one step of the grid can be recorded at all. Printed as
 * a bare duration it reads as measured downtime: a node reported 16.529s for
 * three slow answers on a 3s grid with a 2.5s probe, and the receipt carried
 * nothing a reader could have used to tell the difference.
 *
 * So the line carries what makes it readable — how many outages, how many
 * failures each is made of, and the grid they were seen on. One failure per
 * outage on a coarse grid is three slow answers; six in a row is an outage.
 */
export function describeServiceAvailability(
  availability: ReleaseCommandResult['serviceAvailability'],
  activation?: Pick<
    NonNullable<ReleaseCommandResult['processActivation']>,
    'interruptionMs' | 'actions'
  > | null,
): string {
  const policy = `  service policy ${availability.targetBindingStrategy}`;
  if (availability.status === 'incomplete' || availability.status === 'observer-failed')
    return `${policy} · downtime ${availability.status} · ${availability.sampleCount} retained sample(s)`;
  if (availability.status === 'unavailable')
    return `${policy} · downtime unavailable · ${availability.reason}`;
  if (availability.status !== 'measured')
    return `${policy} · ${unprobedDowntime(activation)}`;
  const seconds = (availability.interruptionMs / 1000).toFixed(3);
  const slow = slowAnswersClause(availability.slowAnswers);
  if (availability.intervals.length === 0)
    return `${policy} · no interruption observed${slow}`;
  const failures = availability.intervals
    .map((interval) => interval.unreadySamples)
    .join('+');
  const resolution = availability.resolution;
  /* A record from before the grid was recorded says so rather than guessing. */
  if (resolution === null) {
    return `${policy} · interruption at most ${seconds}s across ${availability.intervals.length} outage(s) of ${failures} failed sample(s) at an unrecorded resolution${slow}`;
  }
  const probe = resolution.slowestSampleMs;
  const grid = `${(resolution.sampleIntervalMs / 1000).toFixed(1)}s grid${
    probe === null ? '' : `, ${(probe / 1000).toFixed(1)}s slowest probe`
  }`;
  return `${policy} · interruption at most ${seconds}s across ${availability.intervals.length} outage(s) of ${failures} failed sample(s) on a ${grid}${slow}`;
}

/**
 * The answers that came after the probe's deadline, said apart from the outages: the service was
 * slow then, not down, and a reader who sees only an interruption cannot tell the two apart.
 */
function slowAnswersClause(
  slowAnswers: Extract<
    ReleaseCommandResult['serviceAvailability'],
    { status: 'measured' }
  >['slowAnswers'],
): string {
  if (slowAnswers === undefined) return '';
  return ` · ${slowAnswers.samples} slow answer(s), slowest ${(slowAnswers.slowestAnswerMs / 1000).toFixed(1)}s over a ${(slowAnswers.deadlineMs / 1000).toFixed(1)}s deadline`;
}

/**
 * The downtime of a release no availability probe watched, from what the supervisor measured.
 *
 * Three Telegram bots under systemd said `downtime not measured` on every release, while the
 * supervisor had timed its own restarts on each. A bot has no port to probe, so nothing declared
 * `availabilityMeasurement`. A project that declares a probe can also end here, when the release
 * stopped before the probe started, so the line says no probe measured, not that none exists. The supervisor's time runs from the first restart to the new
 * processes read back running. That is a bound from above, not a sample grid, and the line
 * says so. Where there is no such time, the line says why.
 */
function unprobedDowntime(
  activation:
    | Pick<
        NonNullable<ReleaseCommandResult['processActivation']>,
        'interruptionMs' | 'actions'
      >
    | null
    | undefined,
): string {
  const unprobed = 'no availability probe measured this release';
  if (activation?.interruptionMs !== null && activation?.interruptionMs !== undefined)
    return `downtime at most ${(activation.interruptionMs / 1000).toFixed(3)}s by the supervisor, from the first restart to the new processes read back; ${unprobed}`;
  if (
    activation &&
    Object.values(activation.actions).every((action) => action === 'skip')
  )
    return `no process was restarted; ${unprobed}`;
  return activation
    ? `downtime not measured: ${unprobed} and the supervisor kept no restart time`
    : `downtime not measured: ${unprobed} and no process activation was recorded`;
}

export function failedReleaseResult(input: {
  command: ReleaseCommandResult['command'];
  sha: string;
  transport: ReleaseCommandResult['transport'];
  startedAt: Date;
  error: unknown;
  mirror?: MirrorOutcome | null;
  invocationId?: string | null;
  actor?: Actor;
  attemptNumber?: ReleaseAttemptNumber;
  timing?: ReleaseTimingBreakdown;
  observation?: ReleaseObservationIdentity | null;
  targetBindingStrategy?: TargetBindingStrategy;
}): ReleaseCommandResult {
  const finishedAt = new Date();
  const outcome =
    input.error instanceof ReleaseInvocationFailure ? input.error.outcome : undefined;
  const observedAttempt = outcome?.attempt;
  const attempt =
    observedAttempt?.status === 'failed' &&
    observedAttempt.sha === input.sha &&
    (input.invocationId == null || observedAttempt.invocationId === input.invocationId)
      ? observedAttempt
      : undefined;
  const cause =
    input.error instanceof ReleaseInvocationFailure ? input.error.cause : input.error;
  const observedStage =
    cause instanceof LauncherObservationError &&
    cause.reason === 'engine-failed' &&
    cause.evidence?.launcher.sha === input.sha &&
    (input.invocationId == null ||
      cause.evidence.launcher.invocationId === input.invocationId)
      ? cause.evidence?.engine?.stage
      : undefined;
  const engineDetail =
    attempt?.failureDetail ??
    (cause instanceof LauncherObservationError &&
    cause.evidence?.launcher.sha === input.sha
      ? cause.evidence.engine?.failureDetail
      : undefined) ??
    undefined;
  const invocationFailure =
    input.error instanceof ReleaseInvocationFailure ? input.error : null;
  const origin = invocationFailure?.origin;
  const correlatedOrigin =
    origin?.sha === input.sha && origin.invocationId === input.invocationId
      ? origin
      : undefined;
  const failureStage = attempt?.stage ?? observedStage ?? correlatedOrigin?.stage ?? null;
  const wrappedError = wrapReleaseCanonicalJsonError(cause, {
    stage: failureStage ?? input.command,
  });
  const detail =
    wrappedError !== cause && wrappedError instanceof Error
      ? wrappedError.message
      : input.error instanceof Error
        ? input.error.message
        : String(input.error);
  const actor = attempt?.actor ?? input.actor;
  const attemptNumber = attempt?.attemptNumber ?? input.attemptNumber;
  const timing =
    input.timing ??
    (attempt
      ? buildDeployTimingBreakdown({
          stages: attempt.stages,
          freshVerificationDurationMs: attempt.freshVerification?.durationMs ?? 0,
          prepareOperations: attempt.prepareOperations,
          gateEvidence: attempt.gateEvidence,
          ...(attempt.operatorTiming ? { operatorTiming: attempt.operatorTiming } : {}),
        })
      : undefined);
  return ReleaseCommandResultSchema.parse({
    schemaVersion: 4,
    command: input.command,
    status: 'failed',
    sha: input.sha,
    ...(attempt !== undefined ? { previousSha: attempt.previousSha } : {}),
    transport: input.transport,
    runId: null,
    invocationId: input.invocationId ?? null,
    ...(actor ? { actor } : {}),
    ...(attemptNumber !== undefined ? { attemptNumber } : {}),
    ...(timing ? { timing } : {}),
    observation: input.observation ?? null,
    startedAt: input.startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - input.startedAt.getTime(),
    orchestration: [],
    unattributedOrchestration: [],
    stages: attempt?.stages ?? [],
    /* Preserve correlated terminal facts; unavailable observations stay absent. */
    cleanup: attempt?.cleanup ?? null,
    freshVerification: attempt?.freshVerification ?? null,
    verificationOperations: [],
    activationOperations: attempt?.processActivation?.operations ?? [],
    plan: attempt?.plan ?? null,
    plannedStages: attempt?.plannedStages ?? null,
    database: attempt?.database ?? null,
    releaseIntent: attempt?.releaseIntent ?? { status: 'not-provided' },
    candidate: attempt?.candidateDigest
      ? {
          digest: attempt.candidateDigest,
          reused: attempt.candidateReused,
          sealReused: attempt.candidateSealReused,
        }
      : null,
    processActions: attempt?.processActivation?.actions ?? {},
    processDecisions: attempt?.processActivation?.decisions ?? {},
    processActivation: attempt?.processActivation ?? null,
    runtimePublication: attempt?.runtimePublication,
    recovery: attempt?.recovery ?? null,
    attemptId: attempt?.attemptId ?? null,
    recoverySteps: attempt?.recoverySteps ?? [],
    recoveryReasons: attempt?.recoveryReasons ?? [],
    serviceAvailability:
      attempt?.availability ??
      (correlatedOrigin && invocationFailure?.launchState === 'launcher-not-invoked'
        ? {
            status: 'not-measured',
            targetBindingStrategy: input.targetBindingStrategy ?? 'disruptive',
            interruptionMs: null,
          }
        : {
            status: 'unavailable',
            targetBindingStrategy: input.targetBindingStrategy ?? 'disruptive',
            interruptionMs: null,
            reason:
              'The correlated attempt is unavailable; whether availability measurement started is unknown.',
          }),
    publication: null,
    probes: {},
    reportPaths: observedAttempt && !attempt ? [] : (outcome?.reportPaths ?? []),
    slo: null,
    mirror: input.mirror ?? null,
    prepareCache: null,
    buildCaches: [],
    ...(correlatedOrigin && invocationFailure
      ? {
          launch: {
            invocationId: correlatedOrigin.invocationId,
            sha: correlatedOrigin.sha,
            state: invocationFailure.launchState,
          },
        }
      : {}),
    failure: {
      kind: 'command',
      stage: failureStage,
      detail,
      ...(engineDetail ? { engineDetail } : {}),
      ...(() => {
        const tails =
          attempt?.failedRoleLogs && attempt.failedRoleLogs.length > 0
            ? attempt.failedRoleLogs
            : readAttachedFailedRoleLogs(input.error);
        return tails.length > 0 ? { failedRoleLogs: tails } : {};
      })(),
    },
  });
}
