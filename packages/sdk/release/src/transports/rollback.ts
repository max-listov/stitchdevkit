import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { GitShaSchema, parseJsonOrNull } from '../../../src/index.ts';
import type { ReleaseActor } from '../../../src/release-actor.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { ReleaseInvocationPointerSchema } from '../engine/attempt.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { ReleaseRetentionMetadataSchema } from '../engine/evidence-schema.ts';
import { releaseRunnersRoot } from '../engine/layout.ts';
import { activationIsSettled } from '../engine/metadata.ts';
import { ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import { ReleaseInvocationIdSchema } from '../engine/schema-core.ts';
import { activeReleaseProgress } from '../progress/progress-stream.ts';
import { resolveReleaseActorAsync } from '../release/actor-resolve.ts';
import type { ReleaseCommandResult } from '../release/result-schema.ts';
import { readReleaseEvidenceFile } from './outcome-read.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import { bindRemoteDeploymentRuntime, resolveActiveProductionSha } from './repository.ts';
import {
  ROLLBACK_ANSWER_FILE,
  ROLLBACK_STAGE_FILE,
  RollbackNodeAnswerSchema,
  type RollbackRequest,
  RollbackRequestSchema,
} from './rollback-contract.ts';
import { readRollbackCommandResult } from './rollback-result.ts';
import { runServingRunner } from './serving-runner.ts';
import { targetSsh } from './target-ssh.ts';

export class RollbackOutcomeUnavailable extends Error {
  constructor(
    request: Pick<RollbackRequest, 'sha' | 'invocationId' | 'attemptId'>,
    cause: unknown,
    reason = 'rollback-outcome-unavailable',
  ) {
    super(
      `${reason}: ${request.sha}, invocation ${request.invocationId}. Read the node's verdict with deploy result --sha ${request.sha} --attempt ${request.attemptId} --invocation-id ${request.invocationId}`,
      { cause },
    );
    this.name = 'RollbackOutcomeUnavailable';
  }
}

/** Reactivate a retained release and prove the serving SHA with today's runner. */
export async function rollbackProject(
  inputConfig: ReleaseDeployConfig,
  targetSha: string,
  executables?: { ssh?: string; scp?: string },
  invocationId: string = randomUUID(),
  actor?: ReleaseActor,
): Promise<ReleaseCommandResult> {
  const startedAt = new Date();
  const ssh = executables?.ssh ?? 'ssh';
  const config = await bindRemoteDeploymentRuntime(inputConfig, ssh);
  ReleaseInvocationIdSchema.parse(invocationId);
  GitShaSchema.parse(targetSha);
  const existing = await readRollbackInvocation(config, ssh, invocationId);
  if (existing)
    throw new RollbackOutcomeUnavailable(
      existing,
      null,
      'rollback-invocation-already-recorded',
    );
  const activeSha = await resolveActiveProductionSha(config, ssh);
  if (!activeSha)
    throw new Error('Rollback requires an active release; production is empty');
  if (
    activeSha === targetSha &&
    !(await isServingReleaseUnsettled(config, ssh, targetSha))
  )
    throw new Error(await alreadyActiveRefusal(config, ssh, targetSha));

  const resolvedActor = await resolveReleaseActorAsync(
    actor ? { explicit: actor } : undefined,
  );
  const request = RollbackRequestSchema.parse({
    sha: targetSha,
    previousSha: activeSha,
    invocationId,
    attemptId: randomUUID(),
    actor: resolvedActor,
  });
  await assertRetainedRollbackTarget(config, ssh, request);
  let invoked = false;
  const observed = await runServingRunner({
    config,
    sha: targetSha,
    command: rollbackNodeCommand(releaseRuntimeRoot(config.project), request),
    lock: true,
    answerFile: ROLLBACK_ANSWER_FILE,
    purpose: 'manual rollback',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
    onInvoke: () => {
      invoked = true;
      activeReleaseProgress()?.enter('node');
    },
    ...(executables ? { executables } : {}),
  }).then(
    (run) => ({ run }),
    (error: unknown) => {
      if (!invoked) throw error;
      return { error };
    },
  );
  const result = 'run' in observed ? observed.run : undefined;
  const answer = RollbackNodeAnswerSchema.safeParse(
    parseJsonOrNull(result?.stdout ?? ''),
  );
  if (result?.exitCode === 0 && answer.success && answer.data.status === 'refused')
    throw new Error(answer.data.detail);

  // A completed write is authoritative even if SSH stopped before returning it.
  const attemptId =
    answer.success && answer.data.status !== 'refused'
      ? answer.data.attemptId
      : request.attemptId;
  if (answer.success && answer.data.status === 'already-recorded')
    throw new RollbackOutcomeUnavailable(
      { ...request, attemptId },
      null,
      'rollback-invocation-already-recorded',
    );
  try {
    return await readRollbackCommandResult({
      config,
      request: { ...request, attemptId },
      ssh,
      startedAt,
    });
  } catch (error) {
    throw new RollbackOutcomeUnavailable({ ...request, attemptId }, error);
  }
}

/** Bash owns the lock descriptor and passes it directly to both runners. */
export function retainedRollbackCommand(
  runnerRoot: string,
  request: Pick<RollbackRequest, 'sha' | 'previousSha'>,
): string {
  return [
    buildRemoteShellCommand(['cd', runnerRoot]),
    'devkit_sha256_check_quiet checksums.sha256',
    'RETAINED_LOCK=$(bun release-runner.js lock-file)',
    '[ "$RETAINED_LOCK" = "$LOCK_FILE" ] || { echo "rollback-lock-mismatch: retained runner names another deployment lock" >&2; exit 1; }',
    buildRemoteShellCommand([
      'bun',
      'release-runner.js',
      'rollback',
      '--sha',
      request.sha,
      '--expected-current',
      request.previousSha,
    ]),
  ].join(' && ');
}

function rollbackNodeCommand(runtimeRoot: string, request: RollbackRequest): string {
  const runner = path.join(releaseRunnersRoot(runtimeRoot), request.sha);
  const command = ['manual-rollback', JSON.stringify(request)];
  return [
    `${buildRemoteShellCommand([...command, 'prepare'])} "$BASHPID"`,
    [
      `if [ -f ${ROLLBACK_STAGE_FILE} ]; then`,
      'RETAINED_EXIT=0',
      `(${retainedRollbackCommand(runner, request)}) || RETAINED_EXIT=$?`,
      `bun release-runner.js ${buildRemoteShellCommand([...command, 'finish'])} "$RETAINED_EXIT"`,
      'fi',
    ].join('\n'),
  ].join(' && ');
}

async function readRollbackInvocation(
  config: ReleaseDeployConfig,
  ssh: string,
  invocationId: string,
) {
  const file = path.join(
    releaseRuntimeRoot(config.project),
    'state/runtime/invocations',
    `${invocationId}.json`,
  );
  const data = await readOptionalRemoteFile(config, ssh, file);
  if (!data) return null;
  const pointer = ReleaseInvocationPointerSchema.parse(JSON.parse(data));
  if (pointer.invocationId !== invocationId)
    throw new Error('rollback-invocation-pointer-mismatch');
  return pointer;
}

async function assertRetainedRollbackTarget(
  config: ReleaseDeployConfig,
  ssh: string,
  request: RollbackRequest,
): Promise<void> {
  const runner = path.join(
    releaseRunnersRoot(releaseRuntimeRoot(config.project)),
    request.sha,
    'checksums.sha256',
  );
  const remote = await targetSsh({
    ssh,
    target: config.project,
    remote: buildRemoteShellCommand(['test', '-f', runner]),
  });
  const present = await runStageCommand({
    command: remote.command,
    args: remote.args,
    cwd: config.projectRoot,
    descendants: remote.descendants,
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (present.exitCode !== 0)
    throw new Error(
      `rollback-target-runner-missing: ${request.sha} has no persisted runner on the node. Use a retained release with a runner, or release a forward commit.`,
    );
}

async function isServingReleaseUnsettled(
  config: ReleaseDeployConfig,
  ssh: string,
  targetSha: string,
): Promise<boolean> {
  const file = path.join(
    releaseRuntimeRoot(config.project),
    'releases',
    targetSha,
    '.release.json',
  );
  // tolerates: unreadable or missing metadata on the node; treated as settled so refusal stays conservative.
  const raw = await readReleaseEvidenceFile({ config, ssh, mode: 'direct', file }).catch(
    () => null,
  );
  const parsed = ReleaseRetentionMetadataSchema.safeParse(
    raw === null ? null : parseJsonOrNull(raw),
  );
  return parsed.success && !activationIsSettled(parsed.data);
}

async function alreadyActiveRefusal(
  config: ReleaseDeployConfig,
  ssh: string,
  targetSha: string,
): Promise<string> {
  const file = path.join(
    releaseRuntimeRoot(config.project),
    'state',
    config.project.attemptReportFile,
  );
  // tolerates: missing or unreadable attempt evidence. The target is already active either way.
  const raw = await readReleaseEvidenceFile({ config, ssh, mode: 'direct', file }).catch(
    () => null,
  );
  const attempt = ReleaseAttemptSchema.safeParse(
    raw === null ? null : parseJsonOrNull(raw),
  );
  if (
    attempt.success &&
    attempt.data.command === 'rollback' &&
    attempt.data.sha === targetSha &&
    attempt.data.status !== 'verified'
  ) {
    return `rollback-unfinished: ${targetSha} serves, but the rollback that made it current (attempt ${attempt.data.attemptId}) is ${attempt.data.status} and was never verified; run deploy verify to prove and record the serving release`;
  }
  return `Rollback target is already active: ${targetSha}`;
}

async function readOptionalRemoteFile(
  config: ReleaseDeployConfig,
  ssh: string,
  file: string,
): Promise<string> {
  const remote = await targetSsh({
    ssh,
    target: config.project,
    remote: buildRemoteShellCommand([
      'bash',
      '-c',
      'if [ -f "$1" ]; then cat "$1"; fi',
      'rollback-evidence',
      file,
    ]),
  });
  const result = await runStageCommand({
    command: remote.command,
    args: remote.args,
    cwd: config.projectRoot,
    descendants: remote.descendants,
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (result.exitCode !== 0)
    throw new Error(`Rollback cannot read ${file}: ${result.stderr}`);
  return result.stdout;
}
