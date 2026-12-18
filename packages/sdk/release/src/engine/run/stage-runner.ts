import path from 'node:path';
import { isMissing } from '../../../../src/fs-presence.ts';
import { withBuildResources } from '../../build/build-resource-stage.ts';
import { barePortEnvironmentName } from '../../contract/port-variable.ts';
import { wrapReleaseCanonicalJsonError } from '../../release/canonical-json-refusal.ts';
import {
  attemptLogFileName,
  type ReleaseLogArtifactEvidence,
  ReleaseLogArtifactEvidenceSchema,
} from '../../release/log-artifact-contract.ts';
import {
  closeAbandonedAttempts,
  describeAbandonedAttempts,
} from '../abandoned-attempt.ts';
import { describeAttemptFailure } from '../attempt.ts';
import { strayStateIn, strayStateRefusal } from '../candidate-state.ts';
import {
  type ActiveReleaseControl,
  assertReleaseNotCancelled,
  updateActiveReleaseStage,
  writeActiveReleaseControl,
} from '../control.ts';
import { readEnvironmentFileValues } from '../env.ts';
import type { ReleaseLayout } from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { readDeclaredEnvironmentAtSha } from '../private-environment-admission.ts';
import type { ReleaseStage } from '../schema-core.ts';
import { deactivateStageLog, StageLog } from '../stage-log.ts';
import { selectStageLogRedactionValues } from '../stage-log-redaction.ts';
import {
  accountStage,
  collectStageOperations,
  type StageOperationSpan,
} from '../stage-operations.ts';
import { writeAttempt } from './attempt-record.ts';
import type { ReleaseRunContext } from './context.ts';

/**
 * Secret and credential-bearing values the release's commands receive that the log must not show.
 * When `project.json` at `options.sha` has schema version 2, its `env.variables[].secret` flags
 * supply authoritative per-variable secrecy; version 1 and undeclared projects keep the release
 * declaration's `environmentNames.required` and name heuristics. Credential-bearing URLs, known
 * token prefixes, and node-issued database connection strings are always redacted.
 *
 * The file is read before the first stage, and a project that reads no environment has its empty
 * file written by the release itself, in `prepare` (`ensureReleaseDirectories`). Before that first
 * release the file is absent, and absent means there is nothing in it to hide; any other failure
 * to read it (or an unreadable/invalid `project.json` when source is ready) is still a missing
 * redaction source.
 */
export async function releaseRedactionValues(
  options: ReleaseOptions,
  layout: ReleaseLayout,
  input?: { readonly readDeclaration?: boolean },
): Promise<string[]> {
  const entries = await readEnvironmentFileValues(layout.environmentFile).catch(
    (error: unknown) => {
      if (!layout.environmentRead && isMissing(error)) return [];
      throw error;
    },
  );
  const declared =
    input?.readDeclaration === false
      ? null
      : await readDeclaredEnvironmentAtSha({
          repositoryRoot: layout.repositoryRoot,
          sha: options.sha,
        });
  const declaredPlainNames = [
    ...(options.project.environmentNames?.ports ?? []).map(barePortEnvironmentName),
    ...options.project.processes.flatMap((process) => [
      ...Object.keys(process.environment ?? {}),
      ...process.portEnv,
      ...process.stateRootEnv,
      ...Object.keys(process.statePathsEnv),
    ]),
  ];
  const layers: Array<Record<string, string>> = [];
  const nextLayerIndex = new Map<string, number>();
  for (const { key, value } of entries) {
    const index = nextLayerIndex.get(key) ?? 0;
    nextLayerIndex.set(key, index + 1);
    let layer = layers[index];
    if (layer === undefined) {
      layer = {};
      layers.push(layer);
    }
    Object.defineProperty(layer, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (layers.length === 0) layers.push({});
  const declaredSecrecy = declared?.schemaVersion === 2 ? declared.secrecy : undefined;
  const declaredSecrets =
    declared?.schemaVersion === 2
      ? []
      : (options.project.environmentNames?.required ?? []);
  const declaredDatabaseNames = options.project.environmentNames?.database ?? [];
  const databaseValues = Object.values(options.nodeIssuedDatabase);
  const values = new Set<string>();
  for (const [index, environment] of layers.entries()) {
    for (const secret of selectStageLogRedactionValues({
      environment,
      ...(index === 0 ? { databaseValues } : {}),
      ...(declaredSecrecy ? { declaredSecrecy } : {}),
      declaredSecrets,
      declaredDatabaseNames,
      declaredPlainNames,
    })) {
      values.add(secret);
    }
  }
  return [...values];
}

/**
 * Build the release's stage log, or nothing when the redaction source is
 * unavailable: a log that cannot be born redacted is not written at all.
 */
async function createReleaseStageLog(
  options: ReleaseOptions,
  layout: ReleaseLayout,
  attemptId: string,
  sourceReady: boolean,
): Promise<{
  log: StageLog | null;
  failureReason: 'redaction-source-unavailable';
}> {
  const { sha } = options;
  const invocationId = options.invocationId ?? null;
  try {
    return {
      log: new StageLog(
        path.join(layout.attemptsRoot, attemptLogFileName(sha, attemptId)),
        await releaseRedactionValues(options, layout, { readDeclaration: sourceReady }),
        invocationId ? { invocationId, attemptId, sha } : null,
      ),
      failureReason: 'redaction-source-unavailable',
    };
  } catch (error) {
    console.error(`Stage log redaction source unavailable: ${error}`);
    return { log: null, failureReason: 'redaction-source-unavailable' };
  }
}

/**
 * The run's own records, opened before it writes a single event.
 *
 * The stage log is observational: created fail-open (an unreadable environment file means no
 * redaction source, so no log rather than a leaking one) and never allowed to gate or slow
 * the release. What the last run could not close about itself is closed first, because two
 * runs reading as in flight on one deployment is not a state that exists, and the earlier one
 * is the one that cannot say so. The active-release control is what lets another process
 * cancel this run.
 *
 * The stage log is only created here. Activating it is the caller's job, in the function that
 * runs the stages: activation is async-local state, and what an async function activates
 * does not reach the function that awaited it.
 */
export async function openRunRecords(input: {
  options: ReleaseOptions;
  layout: ReleaseLayout;
  attemptId: string;
  startedAt: string;
  progress: { activeStage: ReleaseStage };
  sourceReady: boolean;
}): Promise<{
  stageLog: StageLog | null;
  stageLogFailureReason: 'redaction-source-unavailable';
  activeControl: ActiveReleaseControl;
}> {
  const { options, layout, attemptId, sourceReady } = input;
  const setup = await createReleaseStageLog(options, layout, attemptId, sourceReady);
  const abandoned = await closeAbandonedAttempts({ layout, currentAttemptId: attemptId });
  const abandonedNotice = describeAbandonedAttempts(abandoned);
  if (abandonedNotice) console.log(abandonedNotice);
  const activeControl = await writeActiveReleaseControl(layout, {
    attemptId,
    sha: options.sha,
    command: options.command,
    stage: input.progress.activeStage,
    pid: process.pid,
    transportRunId: options.transportRunId ?? null,
    invocationId: options.invocationId ?? null,
    startedAt: input.startedAt,
  });
  return {
    stageLog: setup.log,
    stageLogFailureReason: setup.failureReason,
    activeControl,
  };
}

/** Closes the stage log: flushed fail-open, because the log never gates the release. */
export async function finishStageLog(context: ReleaseRunContext): Promise<void> {
  deactivateStageLog();
  try {
    await context.stageLog?.flush();
  } catch (error) {
    console.error(`Stage log flush failed: ${error}`);
  }
}

/**
 * The log artifact a finished stage leaves, or why there is none.
 *
 * A stage whose log cannot be captured says so in the attempt (when the run has an
 * invocation to correlate it with) instead of silently having no log: a missing log and an
 * uncaptured one are different facts. A flush that fails after the stage's own evidence was
 * produced replaces that evidence, because the file it names may not be complete.
 */
async function captureStageLog(
  context: ReleaseRunContext,
  name: ReleaseStage,
  stageStartedAt: Date,
  stageFinishedAt: Date,
): Promise<ReleaseLogArtifactEvidence | null> {
  const { options, attemptId, stageLog } = context;
  const captureFailed = (
    reason: 'storage-unavailable' | 'redaction-source-unavailable',
  ): ReleaseLogArtifactEvidence =>
    ReleaseLogArtifactEvidenceSchema.parse({
      status: 'capture-failed',
      invocationId: options.invocationId,
      attemptId,
      sha: options.sha,
      stage: name,
      transitionOrdinal: context.stageNumber,
      reason,
      observedAt: stageFinishedAt.toISOString(),
    });
  let evidence: ReleaseLogArtifactEvidence | null = null;
  try {
    evidence =
      stageLog?.stageFinished(
        name,
        stageFinishedAt.getTime() - stageStartedAt.getTime(),
      ) ?? null;
    await stageLog?.flush();
  } catch (error) {
    console.error(`Stage log capture failed: ${error}`);
    if (options.invocationId) evidence = captureFailed('storage-unavailable');
  }
  if (!stageLog && options.invocationId)
    evidence = captureFailed(context.stageLogFailureReason);
  return evidence;
}

/**
 * Runs one stage: the control and attempt records move to it, the run may be cancelled
 * before it starts (cleanup excepted), and its timing and log artifact are recorded however
 * it ends. Source preparation/build and target database gates use build-resource admission;
 * verified-artifact delivery executes no producer commands and needs no producer scope.
 */
export async function runStage<T>(
  context: ReleaseRunContext,
  name: ReleaseStage,
  label: string,
  action: () => Promise<T>,
): Promise<T> {
  const { options, layout, stageLog } = context;
  context.stageNumber += 1;
  context.progress.activeStage = name;
  context.activeControl = await updateActiveReleaseStage(
    layout,
    context.activeControl,
    name,
  );
  await writeAttempt(context, 'running');
  if (name !== 'cleanup') await assertReleaseNotCancelled(layout, context.activeControl);
  console.log(
    `\n━━ ${context.stageNumber}/${context.plannedStages.length} · ${label} ━━`,
  );
  stageLog?.stageStarted(name, label, context.stageNumber);
  await context.runProgress?.startStep(name);
  const stageStartedAt = new Date();
  const operationSpans: StageOperationSpan[] = [];
  let stageFailed = false;
  try {
    const needsBuildExecution =
      name === 'database-gates' ||
      (!options.releaseArtifact && (name === 'prepare' || name === 'build'));
    /* The stages that run the project's commands in the candidate tree. */
    const before = needsBuildExecution ? await strayStateIn(layout) : [];
    const result = await collectStageOperations(operationSpans, () =>
      needsBuildExecution
        ? withBuildResources(
            {
              ...(options.nodeProfileFile
                ? { profileFile: options.nodeProfileFile }
                : {}),
              assertNotCancelled: () =>
                assertReleaseNotCancelled(layout, context.activeControl),
            },
            action,
          )
        : action(),
    );
    if (needsBuildExecution) {
      const appeared = (await strayStateIn(layout)).filter(
        (directory) => !before.includes(directory),
      );
      if (appeared.length > 0)
        throw new Error(
          strayStateRefusal({
            stage: name,
            appeared,
            commands: stageLog?.stageCommands(name) ?? [],
          }),
        );
    }
    return result;
  } catch (error) {
    stageFailed = true;
    const wrapped = wrapReleaseCanonicalJsonError(error, { stage: name });
    stageLog?.failure(describeAttemptFailure(wrapped));
    throw wrapped;
  } finally {
    await context.runProgress?.finishStep(name, stageFailed ? 'failed' : 'passed');
    const stageFinishedAt = new Date();
    const logEvidence = await captureStageLog(
      context,
      name,
      stageStartedAt,
      stageFinishedAt,
    );
    if (logEvidence) context.logArtifacts.push(logEvidence);
    context.stageTimings.push({
      id: name,
      startedAt: stageStartedAt.toISOString(),
      finishedAt: stageFinishedAt.toISOString(),
      durationMs: stageFinishedAt.getTime() - stageStartedAt.getTime(),
      ...accountStage({
        stage: {
          startedAtMs: stageStartedAt.getTime(),
          finishedAtMs: stageFinishedAt.getTime(),
        },
        operations: operationSpans,
        commands: stageLog?.commandSpans() ?? [],
      }),
    });
  }
}
