import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Actor } from '../../../src/actor.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { resolveActorAsync } from '../actor/resolve.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { ReleaseInvocationIdSchema } from '../contract/observation.ts';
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
import { activeReleaseProgress } from '../progress/progress-stream.ts';
import type { ReleaseCommandResult } from '../release/result-schema.ts';
import { readReleaseEvidence } from './outcome-read.ts';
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
  actor?: Actor,
): Promise<ReleaseCommandResult> {
  const startedAt = new Date();
  const ssh = executables?.ssh ?? 'ssh';
  const config = await bindRemoteDeploymentRuntime(inputConfig, ssh);
  ReleaseInvocationIdSchema.parse(invocationId);
  GitShaSchema.parse(targetSha);
  const [existingOutcome, activeShaOutcome, resolvedActorOutcome, retainedTargetOutcome] =
    await Promise.allSettled([
      readRollbackInvocation(config, ssh, invocationId),
      resolveActiveProductionSha(config, ssh),
      resolveActorAsync(actor ? { explicit: actor } : undefined),
      assertRetainedRollbackTarget(config, ssh, targetSha),
    ]);
  if (existingOutcome.status === 'rejected') throw existingOutcome.reason;
  if (existingOutcome.value)
    throw new RollbackOutcomeUnavailable(
      existingOutcome.value,
      null,
      'rollback-invocation-already-recorded',
    );
  if (activeShaOutcome.status === 'rejected') throw activeShaOutcome.reason;
  const activeSha = activeShaOutcome.value;
  if (!activeSha)
    throw new Error('Rollback requires an active release; production is empty');
  if (activeSha === targetSha) {
    const [unsettled, refusal] = await Promise.all([
      isServingReleaseUnsettled(config, ssh, targetSha),
      alreadyActiveRefusal(config, ssh, targetSha),
    ]);
    if (!unsettled) throw new Error(refusal);
  }

  if (resolvedActorOutcome.status === 'rejected') throw resolvedActorOutcome.reason;
  const request = RollbackRequestSchema.parse({
    sha: targetSha,
    previousSha: activeSha,
    invocationId,
    attemptId: randomUUID(),
    actor: resolvedActorOutcome.value,
  });
  if (retainedTargetOutcome.status === 'rejected') throw retainedTargetOutcome.reason;
  let invoked = false;
  const observed = await runServingRunner({
    config,
    sha: targetSha,
    command: rollbackNodeCommand(request),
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

/**
 * The activation of a rollback, run by the runner beside it: the one this invocation built with the
 * node's current DevKit. The runner retained with the target was frozen at that release, and the
 * records it would read (the serving release's activation intent, its runtime generations) were
 * written by whatever DevKit released since: a runner two generations older refused a field it did
 * not know and left the node unrolled. The engine's rollback restores the target from its own
 * activation evidence, so the newest engine that reads every record leads it. Bash owns the lock
 * descriptor and the runner inherits it.
 */
export function rollbackActivationArguments(
  request: Pick<RollbackRequest, 'sha' | 'previousSha'>,
): string {
  return buildRemoteShellCommand([
    'rollback',
    '--sha',
    request.sha,
    '--expected-current',
    request.previousSha,
    '--public-verification',
    'deferred',
  ]);
}

/** What the node runs for a manual rollback: prepare, the activation, and the record of what it left. */
export function rollbackNodeCommand(request: RollbackRequest): string {
  const command = ['manual-rollback', JSON.stringify(request)];
  return [
    `${buildRemoteShellCommand([...command, 'prepare'])} "$BASHPID"`,
    [
      `if [ -f ${ROLLBACK_STAGE_FILE} ]; then`,
      'ROLLBACK_EXIT=0',
      `bun release-runner.js ${rollbackActivationArguments(request)} || ROLLBACK_EXIT=$?`,
      `bun release-runner.js ${buildRemoteShellCommand([...command, 'finish'])} "$ROLLBACK_EXIT"`,
      'fi',
    ].join('\n'),
  ].join(' && ');
}

async function readRollbackInvocation(
  config: ReleaseDeployConfig,
  ssh: string,
  invocationId: string,
) {
  const document = await readReleaseEvidence({
    config,
    ssh,
    mode: 'direct',
    evidence: path.posix.join('state/runtime/invocations', `${invocationId}.json`),
    optional: true,
  });
  if (document === null) return null;
  const pointer = ReleaseInvocationPointerSchema.parse(document);
  if (pointer.invocationId !== invocationId)
    throw new Error('rollback-invocation-pointer-mismatch');
  return pointer;
}

async function assertRetainedRollbackTarget(
  config: ReleaseDeployConfig,
  ssh: string,
  targetSha: string,
): Promise<void> {
  const runner = path.join(
    releaseRunnersRoot(releaseRuntimeRoot(config.project)),
    targetSha,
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
      `rollback-target-runner-missing: ${targetSha} has no persisted runner on the node. Use a retained release with a runner, or release a forward commit.`,
    );
}

async function isServingReleaseUnsettled(
  config: ReleaseDeployConfig,
  ssh: string,
  targetSha: string,
): Promise<boolean> {
  const evidence = path.posix.join('releases', targetSha, '.release.json');
  // tolerates: unreadable or missing metadata on the node; treated as settled so refusal stays conservative.
  const raw = await readReleaseEvidence({ config, ssh, mode: 'direct', evidence }).catch(
    () => null,
  );
  const parsed = ReleaseRetentionMetadataSchema.safeParse(raw);
  return parsed.success && !activationIsSettled(parsed.data);
}

async function alreadyActiveRefusal(
  config: ReleaseDeployConfig,
  ssh: string,
  targetSha: string,
): Promise<string> {
  const evidence = path.posix.join('state', config.project.attemptReportFile);
  // tolerates: missing or unreadable attempt evidence. The target is already active either way.
  const raw = await readReleaseEvidence({ config, ssh, mode: 'direct', evidence }).catch(
    () => null,
  );
  const attempt = ReleaseAttemptSchema.safeParse(raw);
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
