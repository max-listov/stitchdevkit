import path from 'node:path';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { getActiveReleaseSha } from '../engine/layout.ts';
import type { ReleaseProjectDeclaration } from '../release/project-declaration.ts';
import {
  deploymentIdentityOf,
  type ReleaseNodeBindingContext,
  releaseMachineProject,
} from '../release/project-node-binding.ts';
import type { ReleaseCommandResult } from '../release/result-schema.ts';
import { type ReleaseCliObserver, runDeployCli } from '../runner/deploy.ts';
import { readAttachedFailedRoleLogs } from './failed-role-logs.ts';
import {
  type DevkitSetupOutput,
  DevkitSetupOutputSchema,
  type DevkitSetupStage,
  parseSetupArgs,
  renderSetupHuman,
} from './setup-contract.ts';
import { remoteSetupNode, thisMachineSetupNode } from './setup-node.ts';
import {
  addressStage,
  bindStage,
  environmentStage,
  firstHostStage,
  requireReleasableSite,
  SetupRefusal,
  type SetupTarget,
  type StageOutcome,
  targetsTheNodeCertifies,
} from './setup-stages.ts';
import { DEVKIT_SETUP_USAGE } from './setup-usage.ts';

async function headShaOf(projectRoot: string): Promise<string> {
  const result = await runStageCommand({
    command: 'git',
    args: ['rev-parse', 'HEAD'],
    cwd: projectRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  return GitShaSchema.parse(result.stdout.trim());
}

interface DeployStageOutcome extends StageOutcome {
  readonly activeSha: string | null;
  readonly deployResult: ReleaseCommandResult;
}

async function deployStage(
  target: SetupTarget,
  input: {
    readonly dirty: boolean;
    readonly json: boolean;
    readonly deploy: typeof runDeployCli;
    readonly observer: ReleaseCliObserver | undefined;
  },
): Promise<DeployStageOutcome> {
  const { config, local } = target;
  const args = [...(local ? ['--local'] : []), ...(input.dirty ? ['--dirty'] : [])];
  let result: ReleaseCommandResult | null;
  try {
    result = await input.deploy(config, args, input.observer, {
      suppressOutput: input.json,
    });
  } catch (error) {
    const failedRoleLogs = readAttachedFailedRoleLogs(error);
    throw new SetupRefusal(
      'setup-deploy-failed',
      error instanceof Error ? error.message : String(error),
      'devkit deploy --help',
      failedRoleLogs.length > 0 ? { failedRoleLogs } : {},
      { cause: error },
    );
  }
  const unchanged = result?.status === 'no-op';
  if (result === null || (result.status !== 'succeeded' && !unchanged)) {
    const failedRoleLogs = result?.failure?.failedRoleLogs;
    throw new SetupRefusal(
      'setup-deploy-failed',
      result?.failure?.detail ??
        (result
          ? `First deploy ended with status ${result.status}`
          : 'First deploy did not succeed'),
      'devkit deploy --help',
      {
        activeSha: result?.rollback?.currentSha ?? null,
        ...(failedRoleLogs && failedRoleLogs.length > 0 ? { failedRoleLogs } : {}),
        ...(result ? { deployResult: result } : {}),
      },
    );
  }
  if (!unchanged)
    return {
      status: 'succeeded',
      detail: `verified release ${result.sha.slice(0, 7)}`,
      activeSha: result.sha,
      deployResult: result,
    };
  const runtimeRoot = releaseRuntimeRoot(config.project);
  return {
    status: 'skipped',
    detail: `${result.sha.slice(0, 7)} changes nothing of the active release`,
    /* A commit that changes nothing served is not the active release; a remote node is not asked. */
    activeSha: local
      ? await getActiveReleaseSha({
          currentLink: path.join(runtimeRoot, 'current'),
          releasesRoot: path.join(runtimeRoot, 'releases'),
        })
      : null,
    deployResult: result,
  };
}

/** Bring a project from its folder to a served release: bind, address, first-host, env, deploy. */
export async function runDevkitSetupCommand(input: {
  readonly declaration: ReleaseProjectDeclaration;
  readonly config: ReleaseDeployConfig<RepositoryReleaseProject>;
  readonly args: readonly string[];
  readonly node?: ReleaseNodeBindingContext;
  readonly deploy?: typeof runDeployCli;
  readonly observer?: ReleaseCliObserver;
  readonly write?: (line: string) => void;
  readonly writeError?: (line: string) => void;
}): Promise<number> {
  const write = input.write ?? console.log;
  const writeError = input.writeError ?? console.error;
  const parsed = parseSetupArgs(input.args);
  if (parsed.help) {
    write(DEVKIT_SETUP_USAGE);
    return 0;
  }
  const { projectRoot, project } = input.config;
  const identity = deploymentIdentityOf(project);
  const context = input.node ?? {};
  const local = parsed.local || input.config.transport?.default === 'local';
  const stages: DevkitSetupStage[] = [];
  let targetName = parsed.node ?? (local ? 'local' : 'unbound');

  /** Run one stage and write down how it ended; a refusal without words of its own takes these. */
  const stage = async <T extends StageOutcome>(
    name: DevkitSetupStage['stage'],
    otherwise: { code: string; nextCommand: string },
    action: () => Promise<T>,
  ): Promise<T> => {
    try {
      const outcome = await action();
      stages.push({ stage: name, status: outcome.status, detail: outcome.detail });
      return outcome;
    } catch (error) {
      const refusal =
        error instanceof SetupRefusal
          ? error
          : new SetupRefusal(
              otherwise.code,
              error instanceof Error ? error.message : String(error),
              otherwise.nextCommand,
              {},
              { cause: error },
            );
      stages.push({ stage: name, status: 'failed', detail: refusal.message });
      throw refusal;
    }
  };

  const release = async () => {
    const bound = await stage(
      'bind',
      {
        code: 'setup-bind-failed',
        nextCommand: `devkit bind ${identity.environment} --node <ssh-alias>`,
      },
      () =>
        bindStage({
          project,
          identity,
          context,
          node: parsed.node ?? (local ? 'local' : undefined),
        }),
    );
    targetName = local ? 'local' : bound.node;
    let machine: Awaited<ReturnType<typeof releaseMachineProject>>;
    try {
      machine = await releaseMachineProject({ project, projectRoot, local, context });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      stages.push({ stage: 'first-host', status: 'failed', detail: reason });
      throw new SetupRefusal(
        'setup-node-facts-failed',
        reason,
        'devkit settings',
        {},
        {
          cause: error,
        },
      );
    }
    const config = { ...input.config, project: machine.project };
    const target: SetupTarget = {
      declaration: input.declaration,
      config,
      repository: project,
      identity,
      local,
      node: local
        ? thisMachineSetupNode(machine.project, context.targetRoot)
        : remoteSetupNode({
            config,
            identity,
            node: machine.node,
            sha: await headShaOf(projectRoot),
          }),
    };
    const { addresses } =
      targetsTheNodeCertifies(project).size === 0
        ? { addresses: [] }
        : await stage(
            'address',
            { code: 'setup-address-failed', nextCommand: 'devkit setup' },
            async () => {
              await requireReleasableSite(target);
              return addressStage(target);
            },
          );
    await stage(
      'first-host',
      {
        code: 'setup-first-host-failed',
        nextCommand: 'devkit release first-host --prepare',
      },
      () => firstHostStage(target),
    );
    await stage('env', { code: 'setup-env-failed', nextCommand: 'devkit env list' }, () =>
      environmentStage(target, parsed.envFile),
    );
    const deployed = await stage(
      'deploy',
      { code: 'setup-deploy-failed', nextCommand: 'devkit deploy --help' },
      () =>
        deployStage(target, {
          dirty: parsed.dirty,
          json: parsed.json,
          deploy: input.deploy ?? runDeployCli,
          observer: input.observer,
        }),
    );
    return { deployed, addresses };
  };

  const answer = (
    outcome: Omit<
      DevkitSetupOutput,
      'schema' | 'projectId' | 'environment' | 'target' | 'stages'
    >,
  ): DevkitSetupOutput =>
    DevkitSetupOutputSchema.parse({
      schema: 'devkit-setup/v1',
      projectId: identity.projectId,
      environment: identity.environment,
      target: targetName,
      stages,
      ...outcome,
    });
  const output = await release().then(
    ({ deployed, addresses }) =>
      answer({
        status: 'succeeded',
        activeSha: deployed.activeSha,
        ...(addresses.length > 0 ? { addresses } : {}),
        deployResult: deployed.deployResult,
      }),
    (error: unknown) => {
      if (!(error instanceof SetupRefusal)) throw error;
      return answer({
        status: 'failed',
        activeSha: null,
        code: error.code,
        reason: error.message,
        nextCommand: error.nextCommand,
        ...error.carried,
      });
    },
  );
  const failed = output.status === 'failed';
  if (parsed.json) write(JSON.stringify(output, null, 2));
  else (failed ? writeError : write)(renderSetupHuman(output));
  return failed ? 1 : 0;
}
