import path from 'node:path';
import { z } from 'zod';
import { lstatOrNull, readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../../src/node-target-root.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import { GitShaSchema, isGitSha } from '../../../src/wire-primitives.ts';
import { buildReleaseArtifact } from '../artifact/bundle.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { readThisNodeDeploymentFacts } from '../deployment/node-facts.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
} from '../engine/command.ts';
import { getActiveReleaseSha, releaseRunnersRoot } from '../engine/layout.ts';
import { ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import { DEVKIT_ROLLBACK_USAGE } from '../release/command-usages.ts';
import {
  nodeProject,
  type ReleaseNodeBindingContext,
  releaseMachineProject,
} from '../release/project-node-binding.ts';
import {
  type ReleaseCommandResult,
  ReleaseCommandResultSchema,
} from '../release/result-schema.ts';
import { rollbackActivationArguments, rollbackProject } from '../transports/rollback.ts';
import { servingRunnerNodeScript } from '../transports/serving-runner.ts';
import { formatCliError } from './errors.ts';
import {
  type FailedRoleLogTail,
  FailedRoleLogTailSchema,
  readAttachedFailedRoleLogs,
} from './failed-role-logs.ts';
import { type askNodeDeploymentReleases, inspectDeploymentReleases } from './releases.ts';

export const DevkitRollbackOutputSchema = z.strictObject({
  schema: z.literal('devkit-rollback/v1'),
  status: z.enum(['succeeded', 'refused', 'failed']),
  projectId: z.string().min(1),
  environment: z.string().min(1).nullable(),
  target: z.string().min(1),
  activeSha: GitShaSchema.nullable(),
  targetSha: GitShaSchema.nullable(),
  selectedAutomatically: z.boolean(),
  code: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
  nextCommand: z.string().min(1).optional(),
  failedRoleLogs: z.array(FailedRoleLogTailSchema).optional(),
  result: ReleaseCommandResultSchema.optional(),
});
export type DevkitRollbackOutput = z.infer<typeof DevkitRollbackOutputSchema>;

interface ParsedRollbackArgs {
  readonly help: boolean;
  readonly sha?: string;
  readonly local: boolean;
  readonly runtimeRoot?: string;
  readonly json: boolean;
}

function parseRollbackArgs(args: readonly string[]): ParsedRollbackArgs {
  let sha: string | undefined;
  let local = false;
  let runtimeRoot: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) continue;
    if (token === '--help' || token === '-h') {
      return { help: true, local: false, json: false };
    }
    if (token === '--local') {
      local = true;
    } else if (token === '--json') {
      json = true;
    } else if (token === '--sha') {
      const value = args[index + 1];
      if (!value || !isGitSha(value)) {
        throw new Error('rollback-args-invalid: --sha requires a 40-hex release SHA');
      }
      sha = value;
      index += 1;
    } else if (token === '--runtime-root') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) {
        throw new Error(
          'rollback-args-invalid: --runtime-root requires a directory path',
        );
      }
      runtimeRoot = value;
      index += 1;
    } else if (token.startsWith('-')) {
      throw new Error(`rollback-args-invalid: unknown option ${token}`);
    } else if (sha === undefined) {
      if (!isGitSha(token)) {
        throw new Error(
          `rollback-args-invalid: expected a 40-hex release SHA, got "${token}"`,
        );
      }
      sha = token;
    } else {
      throw new Error(`rollback-args-invalid: unexpected extra argument "${token}"`);
    }
  }
  return {
    help: false,
    ...(sha !== undefined ? { sha } : {}),
    local,
    ...(runtimeRoot !== undefined ? { runtimeRoot } : {}),
    json,
  };
}

async function resolveLocalRuntimeRoot(input: {
  readonly config: ReleaseDeployConfig<RepositoryReleaseProject>;
  readonly explicitRuntimeRoot?: string;
  readonly node?: ReleaseNodeBindingContext;
}): Promise<string> {
  if (input.explicitRuntimeRoot) return path.resolve(input.explicitRuntimeRoot);
  if (
    'runtimeRoot' in input.config.project &&
    typeof input.config.project.runtimeRoot === 'string'
  ) {
    return releaseRuntimeRoot({ runtimeRoot: input.config.project.runtimeRoot });
  }
  const identity = resolveReleaseObservationIdentity(input.config.project);
  if (identity) {
    const facts = await readThisNodeDeploymentFacts({
      identity,
      environmentLink: input.config.project.environmentLink,
      ...(input.node?.targetRoot !== undefined
        ? { targetRoot: input.node.targetRoot }
        : {}),
    });
    return facts.deploymentRoot;
  }
  throw new Error(
    `release-runtime-root-missing: cannot determine local runtime root for ${input.config.project.id}`,
  );
}

/**
 * A local rollback, led like a remote one: the node's current DevKit builds a runner for the target
 * and runs its rollback under the deployment lock. The runner retained with the target says only
 * that the release once activated; it is not asked to read records a later DevKit wrote.
 */
async function runLocalRollback(input: {
  readonly config: ReleaseDeployConfig<RepositoryReleaseProject>;
  readonly runtimeRoot: string;
  readonly activeSha: string;
  readonly targetSha: string;
  readonly node?: ReleaseNodeBindingContext;
}): Promise<{
  ok: boolean;
  code?: string;
  reason?: string;
  failedRoleLogs?: FailedRoleLogTail[];
}> {
  const runnerRoot = path.join(releaseRunnersRoot(input.runtimeRoot), input.targetSha);
  const checksumFile = path.join(runnerRoot, 'checksums.sha256');
  const runnerScript = path.join(runnerRoot, 'release-runner.js');
  if (
    !(await lstatOrNull(checksumFile))?.isFile() ||
    !(await lstatOrNull(runnerScript))?.isFile()
  ) {
    return {
      ok: false,
      code: 'rollback-target-runner-missing',
      reason: `Retained release ${input.targetSha.slice(0, 7)} has no persisted release runner under ${runnerRoot}.`,
    };
  }
  return withRunScratch({ prefix: 'devkit-local-rollback' }, async (scratch) => {
    const runner = path.join(scratch.root, 'runner');
    const { project } = await nodeProject({
      project: input.config.project,
      context: input.node ?? {},
    });
    await buildReleaseArtifact(
      { ...input.config, project, artifactRoot: runner },
      input.targetSha,
    );
    const script = servingRunnerNodeScript({
      remoteRoot: runner,
      lock: true,
      command: rollbackActivationArguments({
        sha: input.targetSha,
        previousSha: input.activeSha,
      }),
    });
    const env: Record<string, string | undefined> = {};
    if (input.node?.targetRoot !== undefined) {
      env[NODE_ROOT_ENVIRONMENT] = input.node.targetRoot;
    }
    const run = await runStageCommand({
      command: 'bash',
      args: ['-c', script],
      cwd: input.config.projectRoot,
      ...(Object.keys(env).length > 0 ? { env } : {}),
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    const attemptRaw = await readTextOrNull(
      path.join(input.runtimeRoot, 'state', input.config.project.attemptReportFile),
    );
    const parsedAttempt = ReleaseAttemptSchema.safeParse(
      attemptRaw === null ? null : parseJsonOrNull(attemptRaw),
    );
    const failedRoleLogs = parsedAttempt.success
      ? parsedAttempt.data.failedRoleLogs
      : undefined;
    if (run.exitCode !== 0) {
      const detail =
        parsedAttempt.success && parsedAttempt.data.failureDetail
          ? parsedAttempt.data.failureDetail
          : run.stderr.trim() ||
            run.stdout.trim() ||
            `local rollback exited ${run.exitCode}`;
      return {
        ok: false,
        ...unfinishedRollback({
          detail,
          stage: parsedAttempt.success ? parsedAttempt.data.stage : null,
          targetSha: input.targetSha,
          servingSha: await getActiveReleaseSha({
            currentLink: path.join(input.runtimeRoot, 'current'),
            releasesRoot: path.join(input.runtimeRoot, 'releases'),
          })
            // tolerates: a release nobody can name; the rollback is then reported as failed, with its reason.
            .catch(() => null),
        }),
        ...(failedRoleLogs && failedRoleLogs.length > 0 ? { failedRoleLogs } : {}),
      };
    }
    const servingSha = await getActiveReleaseSha({
      currentLink: path.join(input.runtimeRoot, 'current'),
      releasesRoot: path.join(input.runtimeRoot, 'releases'),
    });
    if (servingSha !== input.targetSha) {
      return {
        ok: false,
        code: 'rollback-serving-sha-mismatch',
        reason: `Expected active release ${input.targetSha.slice(0, 7)} after rollback, observed ${servingSha?.slice(0, 7) ?? 'none'}.`,
        ...(failedRoleLogs && failedRoleLogs.length > 0 ? { failedRoleLogs } : {}),
      };
    }
    return { ok: true };
  });
}

/**
 * What a rollback that ended with an error left. The release is switched and verified before the old
 * ones are removed, so a cleanup that stopped undid nothing, and the operator is told so.
 */
export function unfinishedRollback(input: {
  detail: string;
  stage: string | null;
  targetSha: string;
  servingSha: string | null;
}): { code: string; reason: string } {
  return input.stage === 'cleanup' && input.servingSha === input.targetSha
    ? {
        code: 'rollback-cleanup-incomplete',
        reason: `${input.targetSha.slice(0, 7)} is active and verified, and older releases were not all removed. ${input.detail}`,
      }
    : { code: 'rollback-failed', reason: input.detail };
}

function renderRollbackHuman(output: DevkitRollbackOutput): string {
  if (output.status === 'succeeded') {
    const autoNote = output.selectedAutomatically ? ' (previous retained release)' : '';
    return [
      `✓ Rolled back ${output.projectId}${output.environment ? ` (${output.environment})` : ''} @ ${output.target}`,
      `  from: ${output.activeSha?.slice(0, 7) ?? 'none'}`,
      `  to:   ${output.targetSha?.slice(0, 7) ?? 'none'}${autoNote}`,
    ].join('\n');
  }
  return formatCliError({
    command: 'rollback',
    message: `${output.code ?? 'rollback-failed'}: ${output.reason ?? 'rollback did not succeed'}`,
    ...(output.nextCommand ? { nextCommand: output.nextCommand } : {}),
    ...(output.failedRoleLogs ? { failedRoleLogs: output.failedRoleLogs } : {}),
  }).trimEnd();
}

/**
 * Execute `devkit rollback [sha] [--local] [--json]` (also used by `devkit release rollback`).
 * When SHA is omitted, automatically picks the previous rollback-capable retained release.
 */
export async function runDevkitRollbackCommand(input: {
  readonly config: ReleaseDeployConfig<RepositoryReleaseProject>;
  readonly args: readonly string[];
  readonly node?: ReleaseNodeBindingContext;
  readonly askReleases?: typeof askNodeDeploymentReleases;
  readonly rollbackRemote?: typeof rollbackProject;
  readonly write?: (line: string) => void;
  readonly writeError?: (line: string) => void;
}): Promise<number> {
  const write = input.write ?? console.log;
  const writeError = input.writeError ?? console.error;
  const parsed = parseRollbackArgs(input.args);
  if (parsed.help) {
    write(DEVKIT_ROLLBACK_USAGE);
    return 0;
  }

  const useLocal =
    parsed.local ||
    parsed.runtimeRoot !== undefined ||
    input.config.transport?.default === 'local';

  const releases = await inspectDeploymentReleases({
    config: input.config,
    local: useLocal,
    ...(parsed.runtimeRoot ? { runtimeRoot: parsed.runtimeRoot } : {}),
    ...(input.node ? { node: input.node } : {}),
    ...(input.askReleases ? { askReleases: input.askReleases } : {}),
  });

  const emit = (payload: DevkitRollbackOutput): number => {
    const validated = DevkitRollbackOutputSchema.parse(payload);
    if (parsed.json) {
      write(JSON.stringify(validated, null, 2));
    } else if (validated.status === 'succeeded') {
      write(renderRollbackHuman(validated));
    } else {
      writeError(renderRollbackHuman(validated));
    }
    return validated.status === 'succeeded' ? 0 : 1;
  };

  if (releases.activeSha === null) {
    return emit({
      schema: 'devkit-rollback/v1',
      status: 'refused',
      projectId: releases.projectId,
      environment: releases.environment,
      target: releases.target,
      activeSha: null,
      targetSha: parsed.sha ?? null,
      selectedAutomatically: parsed.sha === undefined,
      code: 'rollback-no-active-release',
      reason: 'No active release is currently serving; there is nothing to roll back.',
      nextCommand: 'devkit setup',
    });
  }

  const selectedAutomatically = parsed.sha === undefined;
  const targetSha = parsed.sha ?? releases.previousRollbackSha;

  if (targetSha === null) {
    const retainedCount = releases.releases.filter(
      (r) => r.sha !== releases.activeSha,
    ).length;
    const reason =
      retainedCount === 0
        ? `Only one release (${releases.activeSha.slice(0, 7)}) exists; no previous retained release is available to roll back to.`
        : `No retained release is rollback-capable (${releases.releases
            .filter((r) => r.sha !== releases.activeSha)
            .map((r) => `${r.shortSha}: ${r.rollbackUnavailableReason ?? 'unavailable'}`)
            .join('; ')}).`;
    return emit({
      schema: 'devkit-rollback/v1',
      status: 'refused',
      projectId: releases.projectId,
      environment: releases.environment,
      target: releases.target,
      activeSha: releases.activeSha,
      targetSha: null,
      selectedAutomatically: true,
      code: 'rollback-no-previous-release',
      reason,
      nextCommand: 'devkit releases',
    });
  }

  if (targetSha === releases.activeSha) {
    const activeEntry = releases.releases.find((r) => r.sha === releases.activeSha);
    if (activeEntry?.status !== 'unsettled') {
      return emit({
        schema: 'devkit-rollback/v1',
        status: 'refused',
        projectId: releases.projectId,
        environment: releases.environment,
        target: releases.target,
        activeSha: releases.activeSha,
        targetSha,
        selectedAutomatically,
        code: 'rollback-already-active',
        reason: `Release ${targetSha.slice(0, 7)} is already the active serving release.`,
        nextCommand: 'devkit releases',
      });
    }
  }

  if (useLocal) {
    const runtimeRoot = await resolveLocalRuntimeRoot({
      config: input.config,
      ...(parsed.runtimeRoot ? { explicitRuntimeRoot: parsed.runtimeRoot } : {}),
      ...(input.node ? { node: input.node } : {}),
    });
    const outcome = await runLocalRollback({
      config: input.config,
      runtimeRoot,
      activeSha: releases.activeSha,
      targetSha,
      ...(input.node ? { node: input.node } : {}),
    });
    if (!outcome.ok) {
      return emit({
        schema: 'devkit-rollback/v1',
        status: outcome.code === 'rollback-target-runner-missing' ? 'refused' : 'failed',
        projectId: releases.projectId,
        environment: releases.environment,
        target: releases.target,
        activeSha: releases.activeSha,
        targetSha,
        selectedAutomatically,
        code: outcome.code ?? 'rollback-failed',
        reason: outcome.reason ?? 'Local rollback failed.',
        nextCommand:
          outcome.code === 'rollback-target-runner-missing'
            ? 'devkit releases'
            : 'devkit deploy verify',
        ...(outcome.failedRoleLogs ? { failedRoleLogs: outcome.failedRoleLogs } : {}),
      });
    }
    return emit({
      schema: 'devkit-rollback/v1',
      status: 'succeeded',
      projectId: releases.projectId,
      environment: releases.environment,
      target: releases.target,
      activeSha: releases.activeSha,
      targetSha,
      selectedAutomatically,
    });
  }

  try {
    const bound = await releaseMachineProject({
      project: input.config.project,
      projectRoot: input.config.projectRoot,
      local: false,
      context: input.node ?? {},
    });
    const result: ReleaseCommandResult = await (input.rollbackRemote ?? rollbackProject)(
      { ...input.config, project: bound.project },
      targetSha,
    );
    const failedRoleLogs = result.failure?.failedRoleLogs;
    return emit({
      schema: 'devkit-rollback/v1',
      status: result.status === 'succeeded' ? 'succeeded' : 'failed',
      projectId: releases.projectId,
      environment: releases.environment,
      target: releases.target,
      activeSha: releases.activeSha,
      targetSha,
      selectedAutomatically,
      ...(result.status !== 'succeeded'
        ? {
            code: 'rollback-failed',
            reason:
              result.failure?.detail ?? `rollback ended with status ${result.status}`,
            nextCommand: 'devkit deploy verify',
          }
        : {}),
      ...(failedRoleLogs && failedRoleLogs.length > 0 ? { failedRoleLogs } : {}),
      result,
    });
  } catch (error) {
    const failedRoleLogs = readAttachedFailedRoleLogs(error);
    return emit({
      schema: 'devkit-rollback/v1',
      status: 'failed',
      projectId: releases.projectId,
      environment: releases.environment,
      target: releases.target,
      activeSha: releases.activeSha,
      targetSha,
      selectedAutomatically,
      code: 'rollback-failed',
      reason: error instanceof Error ? error.message : String(error),
      nextCommand: 'devkit releases',
      ...(failedRoleLogs.length > 0 ? { failedRoleLogs } : {}),
    });
  }
}
