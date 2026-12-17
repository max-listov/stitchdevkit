import path from 'node:path';
import { GitShaSchema } from '../../../src/index.ts';
import {
  declaredEnvironmentProblems,
  undeclaredReleaseRequirements,
} from '../contract/declared-environment-values.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { deploymentSuppliedEnvironmentNames } from '../contract/deployment-environment-names.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { withDiagnosticCommandOutput } from '../engine/command-output.ts';
import { prepareFirstHostNode } from '../node/first-host-prepare.ts';
import type { ReleaseProjectDeclaration } from '../release/project-declaration.ts';
import {
  deploymentIdentityOf,
  type ReleaseNodeBindingContext,
  ReleaseNodeBindingRefusal,
  readDeploymentBinding,
  releaseMachineProject,
  runBindCommand,
} from '../release/project-node-binding.ts';
import type { ReleaseCommandResult } from '../release/result-schema.ts';
import { type ReleaseCliObserver, runDeployCli } from '../runner/deploy.ts';
import { runStaticSiteFirstHostCommand } from '../static-site/static-site-first-host.ts';
import { runServingRunner } from '../transports/serving-runner.ts';
import { askNodeDeploymentEnvKeys, declaredEnvNamesOf } from './env.ts';
import {
  readEnvFileKeys,
  readEnvironmentDocument,
  readExistingEnvEntries,
  writeEnvFileAtomic,
} from './env-file.ts';
import { readAttachedFailedRoleLogs } from './failed-role-logs.ts';
import {
  DEVKIT_SETUP_USAGE,
  type DevkitSetupOutput,
  DevkitSetupOutputSchema,
  type DevkitSetupStage,
  parseSetupArgs,
  renderSetupHuman,
} from './setup-contract.ts';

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

type BoundSetupProject = Awaited<ReturnType<typeof releaseMachineProject>>;

async function runSetupFirstHostStage(input: {
  readonly declaration: ReleaseProjectDeclaration;
  readonly config: ReleaseDeployConfig<RepositoryReleaseProject>;
  readonly bound: BoundSetupProject;
  readonly useLocal: boolean;
}): Promise<string> {
  const boundConfig = { ...input.config, project: input.bound.project };
  if (input.declaration.staticSiteRelease) {
    const res = await runStaticSiteFirstHostCommand({
      config: boundConfig,
      args: ['--prepare'],
      write: () => {},
    });
    if (res.status !== 'ready') {
      throw new Error(`static-site first-host readiness is ${res.status}`);
    }
    return 'static-site node prerequisites ready';
  }
  if (input.useLocal) {
    const prepared = await prepareFirstHostNode({ project: input.bound.project });
    return `runtime ${prepared.runtimeRoot.status}, repo ${prepared.repository.status}`;
  }
  const sha = await headShaOf(input.config.projectRoot);
  const run = await runServingRunner({
    config: boundConfig,
    sha,
    command: 'first-host --prepare',
    lock: false,
    purpose: 'first-host prepare',
  });
  if (run.exitCode !== 0) {
    throw new Error(run.stderr.trim() || `first-host --prepare exited ${run.exitCode}`);
  }
  return `prepared host ${input.bound.project.sshHost}`;
}

async function runSetupEnvStage(input: {
  readonly declaration: ReleaseProjectDeclaration;
  readonly config: ReleaseDeployConfig<RepositoryReleaseProject>;
  readonly bound: BoundSetupProject;
  readonly identity: ReturnType<typeof deploymentIdentityOf>;
  readonly useLocal: boolean;
  readonly envFile?: string;
}): Promise<
  | { ok: true; detail: string }
  | { ok: false; code: string; reason: string; nextCommand: string }
> {
  const { declaredSecrets, declared } = await declaredEnvNamesOf(
    input.declaration,
    input.config.project,
    input.config.projectRoot,
  );
  const undeclared = declared
    ? undeclaredReleaseRequirements(
        declared,
        input.config.project.environmentNames?.required ?? [],
      )
    : [];
  if (undeclared.length > 0)
    return {
      ok: false,
      code: 'setup-env-undeclared',
      reason: undeclared.join('; '),
      nextCommand: 'devkit env diff',
    };
  if (input.useLocal) {
    const targetEnvFile = input.bound.project.environmentFile;
    if (input.envFile) {
      const incoming = readEnvironmentDocument(
        path.resolve(input.config.projectRoot, input.envFile),
      );
      const existing = await readExistingEnvEntries(targetEnvFile);
      await writeEnvFileAtomic(targetEnvFile, { ...existing, ...incoming });
    }
    let existingKeys = await readEnvFileKeys(targetEnvFile);
    if (!existingKeys.present && declaredSecrets.length === 0) {
      await writeEnvFileAtomic(targetEnvFile, {});
      existingKeys = await readEnvFileKeys(targetEnvFile);
    }
    const keySet = new Set(existingKeys.keys);
    const missing = declaredSecrets.filter((name) => !keySet.has(name));
    if (missing.length > 0) {
      return {
        ok: false,
        code: 'setup-env-missing',
        reason: `Required secret environment key(s) missing: ${missing.join(', ')}`,
        nextCommand: `devkit env set ${missing[0]} --stdin`,
      };
    }
    if (declared) {
      const problems = declaredEnvironmentProblems({
        declared,
        values: await readExistingEnvEntries(targetEnvFile),
        supplied: deploymentSuppliedEnvironmentNames(input.config.project, {
          listenerVariables: declared.listenerVariables,
        }),
      });
      if (problems.length > 0)
        return {
          ok: false,
          code: 'setup-env-invalid',
          reason: `${targetEnvFile}: ${problems.join('; ')}`,
          nextCommand: `devkit env set ${problems[0]?.split(' ')[0] ?? 'KEY'} --stdin`,
        };
    }
    return {
      ok: true,
      detail: `${existingKeys.keys.length} key(s) ready at ${targetEnvFile} (mode 0600)`,
    };
  }
  const answer = await askNodeDeploymentEnvKeys({
    identity: input.identity,
    environmentLink: input.bound.project.environmentLink,
    node: input.bound.node,
    cwd: input.config.projectRoot,
  });
  const keySet = new Set(answer.keys);
  const missing = declaredSecrets.filter((name) => !keySet.has(name));
  if (missing.length > 0) {
    return {
      ok: false,
      code: 'setup-env-missing',
      reason: `Required secret environment key(s) missing on ${input.bound.project.sshHost}: ${missing.join(', ')}`,
      nextCommand: 'devkit env diff',
    };
  }
  return {
    ok: true,
    detail: `${answer.keys.length} key(s) present on ${input.bound.project.sshHost}`,
  };
}

/**
 * Execute `devkit setup`: bind (if needed) -> first-host prepare -> env check/install -> first deploy.
 */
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

  const identity = deploymentIdentityOf(input.config.project);
  const nodeContext = input.node ?? {};
  const useLocal = parsed.local || input.config.transport?.default === 'local';
  const stages: DevkitSetupStage[] = [];
  let targetLabel = parsed.node ?? (useLocal ? 'local' : 'unbound');

  const finish = (payload: DevkitSetupOutput): number => {
    const validated = DevkitSetupOutputSchema.parse(payload);
    if (parsed.json) {
      write(JSON.stringify(validated, null, 2));
    } else if (validated.status === 'succeeded') {
      write(renderSetupHuman(validated));
    } else {
      writeError(renderSetupHuman(validated));
    }
    return validated.status === 'succeeded' ? 0 : 1;
  };

  // Stage 1: bind
  try {
    const existing = await readDeploymentBinding(identity, nodeContext);
    targetLabel = useLocal ? 'local' : existing.node;
    stages.push({
      stage: 'bind',
      status: 'skipped',
      detail: `already bound to ${existing.node}`,
    });
  } catch (error) {
    if (
      !(error instanceof ReleaseNodeBindingRefusal) ||
      error.code !== 'deployment-binding-missing'
    ) {
      stages.push({
        stage: 'bind',
        status: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      });
      return finish({
        schema: 'devkit-setup/v1',
        status: 'failed',
        projectId: identity.projectId,
        environment: identity.environment,
        target: targetLabel,
        activeSha: null,
        stages,
        code: 'setup-bind-failed',
        reason: error instanceof Error ? error.message : String(error),
        nextCommand: `devkit bind ${identity.environment} --node <ssh-alias>`,
      });
    }
    const desiredNode = parsed.node ?? (useLocal ? 'local' : undefined);
    if (!desiredNode) {
      const reason = `Deployment ${identity.projectId}/${identity.environment} is not bound to a node yet; pass --node <ssh-alias> or --local.`;
      stages.push({ stage: 'bind', status: 'failed', detail: reason });
      return finish({
        schema: 'devkit-setup/v1',
        status: 'failed',
        projectId: identity.projectId,
        environment: identity.environment,
        target: targetLabel,
        activeSha: null,
        stages,
        code: 'deployment-binding-missing',
        reason,
        nextCommand: 'devkit setup --node <ssh-alias>',
      });
    }
    const bindLog: string[] = [];
    const bindExit = await runBindCommand({
      project: input.config.project,
      args: [identity.environment, '--node', desiredNode],
      context: nodeContext,
      write: (line) => bindLog.push(line),
    });
    if (bindExit !== 0) {
      const reason = bindLog.join('; ') || `bind exited with code ${bindExit}`;
      stages.push({ stage: 'bind', status: 'failed', detail: reason });
      return finish({
        schema: 'devkit-setup/v1',
        status: 'failed',
        projectId: identity.projectId,
        environment: identity.environment,
        target: desiredNode,
        activeSha: null,
        stages,
        code: 'setup-bind-failed',
        reason,
        nextCommand: `devkit bind ${identity.environment} --node <ssh-alias>`,
      });
    }
    targetLabel = useLocal ? 'local' : desiredNode;
    stages.push({
      stage: 'bind',
      status: 'succeeded',
      detail: `bound ${identity.environment} to ${desiredNode}`,
    });
  }

  // Resolve bound node facts
  let bound: Awaited<ReturnType<typeof releaseMachineProject>>;
  try {
    bound = await releaseMachineProject({
      project: input.config.project,
      projectRoot: input.config.projectRoot,
      local: useLocal,
      context: nodeContext,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    stages.push({ stage: 'first-host', status: 'failed', detail: reason });
    return finish({
      schema: 'devkit-setup/v1',
      status: 'failed',
      projectId: identity.projectId,
      environment: identity.environment,
      target: targetLabel,
      activeSha: null,
      stages,
      code: 'setup-node-facts-failed',
      reason,
      nextCommand: 'devkit node-policy check',
    });
  }
  const boundConfig = { ...input.config, project: bound.project };

  // Stage 2: first-host
  try {
    const detail = await runSetupFirstHostStage({
      declaration: input.declaration,
      config: input.config,
      bound,
      useLocal,
    });
    stages.push({ stage: 'first-host', status: 'succeeded', detail });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    stages.push({ stage: 'first-host', status: 'failed', detail: reason });
    return finish({
      schema: 'devkit-setup/v1',
      status: 'failed',
      projectId: identity.projectId,
      environment: identity.environment,
      target: targetLabel,
      activeSha: null,
      stages,
      code: 'setup-first-host-failed',
      reason,
      nextCommand: 'devkit release first-host --prepare',
    });
  }

  // Stage 3: env (never prints values)
  try {
    const envOutcome = await runSetupEnvStage({
      declaration: input.declaration,
      config: input.config,
      bound,
      identity,
      useLocal,
      ...(parsed.envFile ? { envFile: parsed.envFile } : {}),
    });
    if (!envOutcome.ok) {
      stages.push({ stage: 'env', status: 'failed', detail: envOutcome.reason });
      return finish({
        schema: 'devkit-setup/v1',
        status: 'failed',
        projectId: identity.projectId,
        environment: identity.environment,
        target: targetLabel,
        activeSha: null,
        stages,
        code: envOutcome.code,
        reason: envOutcome.reason,
        nextCommand: envOutcome.nextCommand,
      });
    }
    stages.push({ stage: 'env', status: 'succeeded', detail: envOutcome.detail });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    stages.push({ stage: 'env', status: 'failed', detail: reason });
    return finish({
      schema: 'devkit-setup/v1',
      status: 'failed',
      projectId: identity.projectId,
      environment: identity.environment,
      target: targetLabel,
      activeSha: null,
      stages,
      code: 'setup-env-failed',
      reason,
      nextCommand: 'devkit env list',
    });
  }

  // Stage 4: deploy
  const deployArgs = [
    ...(useLocal ? ['--local'] : []),
    ...(parsed.dirty ? ['--dirty'] : []),
  ];
  try {
    const executeDeploy = () =>
      (input.deploy ?? runDeployCli)(boundConfig, deployArgs, input.observer, {
        suppressOutput: parsed.json,
      });
    const deployResult: ReleaseCommandResult | null = parsed.json
      ? await withDiagnosticCommandOutput(executeDeploy)
      : await executeDeploy();
    if (deployResult?.status !== 'succeeded') {
      const failedRoleLogs = deployResult?.failure?.failedRoleLogs;
      const reason =
        deployResult?.failure?.detail ??
        (deployResult
          ? `First deploy ended with status ${deployResult.status}`
          : 'First deploy did not succeed');
      stages.push({ stage: 'deploy', status: 'failed', detail: reason });
      return finish({
        schema: 'devkit-setup/v1',
        status: 'failed',
        projectId: identity.projectId,
        environment: identity.environment,
        target: targetLabel,
        activeSha: deployResult?.rollback?.currentSha ?? null,
        stages,
        code: 'setup-deploy-failed',
        reason,
        nextCommand: 'devkit deploy --help',
        ...(failedRoleLogs && failedRoleLogs.length > 0 ? { failedRoleLogs } : {}),
        ...(deployResult ? { deployResult } : {}),
      });
    }
    stages.push({
      stage: 'deploy',
      status: 'succeeded',
      detail: `verified release ${deployResult.sha.slice(0, 7)}`,
    });
    return finish({
      schema: 'devkit-setup/v1',
      status: 'succeeded',
      projectId: identity.projectId,
      environment: identity.environment,
      target: targetLabel,
      activeSha: deployResult.sha,
      stages,
      deployResult,
    });
  } catch (error) {
    const failedRoleLogs = readAttachedFailedRoleLogs(error);
    const reason = error instanceof Error ? error.message : String(error);
    stages.push({ stage: 'deploy', status: 'failed', detail: reason });
    return finish({
      schema: 'devkit-setup/v1',
      status: 'failed',
      projectId: identity.projectId,
      environment: identity.environment,
      target: targetLabel,
      activeSha: null,
      stages,
      code: 'setup-deploy-failed',
      reason,
      nextCommand: 'devkit deploy --help',
      ...(failedRoleLogs.length > 0 ? { failedRoleLogs } : {}),
    });
  }
}
