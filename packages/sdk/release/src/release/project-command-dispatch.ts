import { buildReleaseArtifact } from '../artifact/bundle.ts';
import { assertRunnerEntrypointInsideProject } from '../artifact/project-containment.ts';
import { declaredEnvNamesOf, runDevkitEnvCommand } from '../cli/env.ts';
import { runDevkitReleasesCommand } from '../cli/releases.ts';
import { runDevkitRollbackCommand } from '../cli/rollback.ts';
import { runDevkitSetupCommand } from '../cli/setup.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  type ReachableReleaseProject,
  type ReleaseProject,
  type RepositoryReleaseProject,
  repositoryHalf,
} from '../contract/project.ts';
import { runDeploymentInstallCli } from '../deployment/install-cli.ts';
import type { DeploymentFactsRead } from '../deployment/node-facts.ts';
import {
  DESKTOP_RELEASE_USAGE,
  runDesktopReleaseCommand,
} from '../desktop/desktop-release-command.ts';
import { runEpochCli } from '../epochs/repo-cli.ts';
import { adoptManagedApplicationRelease } from '../managed-application/managed-application-adopt.ts';
import { runManagedApplicationFirstHostCommand } from '../managed-application/managed-application-first-host.ts';
import { type ReleaseCliObserver, runDeployCli } from '../runner/deploy.ts';
import { releaseRunnerProgram } from '../runner/release-runner-program.ts';
import { ReleaseUsageError } from '../runner/release-usage-error.ts';
import { isReleaseEngineCommand, runReleaseEngineCli } from '../runner/runner.ts';
import type { RunnerContext, RunnerOfContext } from '../runner/runner-command.ts';
import {
  REPOSITORY_COMMANDS,
  repositoryCommandOf,
} from '../runner/runner-repository-commands.ts';
import {
  deployNeedsNodeRunPlace,
  withRunnerNodeRunPlace,
} from '../runner/runner-run-place.ts';
import { runStaticSiteFirstHostCommand } from '../static-site/static-site-first-host.ts';
import { askNodeDeploymentTraffic, type NodeAsk } from '../transports/node-ask.ts';
import { type ReleaseProjectDeclaration, requireRelease } from './project-declaration.ts';
import { runExplainCommand } from './project-explain-cli.ts';
import { explainedTrafficSwitching } from './project-explain-traffic.ts';
import {
  deploymentIdentityOf,
  type ReleaseNodeBindingContext,
  runBindCommand,
} from './project-node-binding.ts';

/** What every dispatch is handed: the declaration, the command line and where output goes. */
interface ReleaseCommandDispatch {
  declaration: ReleaseProjectDeclaration;
  projectRoot: string;
  args: string[];
  usage: string;
  write: (line: string) => void;
  writeError?: (line: string) => void;
  node: ReleaseNodeBindingContext;
  deps?: {
    deploy?: typeof runDeployCli;
    engine?: typeof runReleaseEngineCli;
    runPlace?: typeof withRunnerNodeRunPlace;
  };
}

/** Every command that runs the runner's program holds it inside the project first. */
async function assertRunnerInside<P extends RepositoryReleaseProject>(
  config: ReleaseDeployConfig<P>,
): Promise<void> {
  await assertRunnerEntrypointInsideProject(
    config.projectRoot,
    releaseRunnerProgram(config).graphRoot,
  );
}

function runnerOf<P extends RepositoryReleaseProject>(
  config: ReleaseDeployConfig<P>,
): RunnerOfContext {
  return {
    runnerEntrypoint: config.runnerEntrypoint,
    ...(config.generatedRunner ? { generatedRunner: config.generatedRunner } : {}),
  };
}

/** `bind` and `desktop`: the declaration alone, no project half bound. */
export async function dispatchDeclarationCommand(
  input: ReleaseCommandDispatch & { project: RepositoryReleaseProject | null },
): Promise<void> {
  const [command, ...rest] = input.args;
  if (command === 'bind') {
    if (!input.project)
      throw new Error(
        'bind needs a project: export managedApplicationRelease, staticSiteRelease or releaseDeployConfig',
      );
    process.exitCode = await runBindCommand({
      project: input.project,
      args: rest,
      context: input.node,
      write: input.write,
    });
    return;
  }
  if (!input.declaration.desktopRelease)
    throw new Error('desktop needs a desktop application: export desktopRelease');
  if (rest[0] === '--help' || rest[0] === '-h') {
    input.write(DESKTOP_RELEASE_USAGE);
    return;
  }
  await runDesktopReleaseCommand({
    release: input.declaration.desktopRelease,
    projectRoot: input.projectRoot,
    args: rest,
    write: input.write,
  });
}

/** `explain`, `check`, `gate`, `epoch due|init` and `adopt`: the repository half, no node read. */
export async function dispatchRepositoryCommand(
  input: ReleaseCommandDispatch & {
    config: ReleaseDeployConfig<RepositoryReleaseProject>;
  },
): Promise<void> {
  if (input.args[0] === 'adopt') {
    const receipt = await adoptManagedApplicationRelease({
      release: requireRelease(input.declaration, 'adopt'),
      projectRoot: input.projectRoot,
    });
    input.write(JSON.stringify(receipt));
    return;
  }
  const command = repositoryCommandOf(input.args);
  if (command === null)
    throw new ReleaseUsageError('not a repository command', input.usage);
  await assertRunnerInside(input.config);
  /* Only the repository half travels: a fact a caller bound earlier does not reach the command. */
  await REPOSITORY_COMMANDS[command]({
    project: repositoryHalf(input.config.project),
    projectRoot: input.config.projectRoot,
    args: input.args,
    capabilities: {
      runner: runnerOf(input.config),
      ...(input.config.componentGraph
        ? { componentGraph: input.config.componentGraph }
        : {}),
      write: input.write,
    },
  });
}

/** `deploy`, `bundle`, `epoch` and a site's `first-host`: bound to the node they reach. */
export async function dispatchReleaseMachineCommand(
  input: ReleaseCommandDispatch & {
    config: ReleaseDeployConfig<ReachableReleaseProject>;
    answer: DeploymentFactsRead;
    nodeAsk: NodeAsk;
  },
): Promise<void> {
  const { config, declaration, projectRoot } = input;
  const [command, ...rest] = input.args;
  if (command === 'first-host') {
    const result = await runStaticSiteFirstHostCommand({
      config,
      args: rest,
      write: input.write,
    });
    if (result.status !== 'ready') process.exitCode = 1;
    return;
  }
  await assertRunnerInside(config);
  if (command === 'explain') {
    const project = repositoryHalf(config.project);
    const identity = deploymentIdentityOf(project);
    const ask = input.node.askTraffic ?? askNodeDeploymentTraffic;
    await runExplainCommand({
      args: input.args,
      project,
      projectRoot,
      componentGraph: config.componentGraph,
      nodeFacts: { node: config.project.sshHost, ...input.answer },
      trafficSwitching: await explainedTrafficSwitching({
        project,
        ask: () => ask({ identity, node: input.nodeAsk, cwd: projectRoot }),
      }),
      write: input.write,
    });
    return;
  }
  if (command === 'bundle') {
    await buildReleaseArtifact(config);
    return;
  }
  if (command === 'epoch') {
    process.exitCode = await runEpochCli({
      project: config.project,
      projectRoot,
      args: rest,
      write: input.write,
    });
    return;
  }
  await deployFromReleaseMachine({
    ...input,
    config,
    rest,
    observer: declaration.deployObserver,
  });
}

async function deployFromReleaseMachine(
  input: ReleaseCommandDispatch & {
    config: ReleaseDeployConfig<ReachableReleaseProject>;
    rest: string[];
    observer: ReleaseCliObserver | undefined;
  },
): Promise<void> {
  const { config, declaration, projectRoot, rest } = input;
  const environment = deploymentIdentityOf(config.project).environment;
  const executeDeploy = async () => {
    await declaration.beforeDeploy?.({ args: rest, projectRoot, environment });
    const result = await (input.deps?.deploy ?? runDeployCli)(
      config,
      rest,
      input.observer,
    );
    if (
      declaration.afterVerifiedDeploy &&
      result?.command === 'deploy' &&
      result.status === 'succeeded'
    ) {
      try {
        await declaration.afterVerifiedDeploy({ result, projectRoot, environment });
      } catch (error) {
        console.error(
          `after-verified-deploy failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        process.exitCode = 1;
      }
    }
  };
  if (deployNeedsNodeRunPlace(rest, config.transport?.default ?? 'direct')) {
    await (input.deps?.runPlace ?? withRunnerNodeRunPlace)({
      projectId: config.project.id,
      command: 'deploy',
      args: input.args,
      invocation: releaseRunnerProgram(config).invocation,
      action: executeDeploy,
    });
    return;
  }
  await executeDeploy();
}

/**
 * An application's `first-host`, `deploy deployment-install`, `release-run` and every engine
 * command: on the node, bound by
 * the node's own profile. `release-run` is the engine's `deploy` a release run executes there, for
 * a fixture that drives the real engine on an isolated node; a bare `deploy` is the operator's.
 */
export async function dispatchNodeCommand(
  input: ReleaseCommandDispatch & { config: ReleaseDeployConfig<ReleaseProject> },
): Promise<void> {
  const { config } = input;
  const [command, ...rest] = input.args;
  if (command === 'first-host') {
    const result = await runManagedApplicationFirstHostCommand({
      release: {
        ...requireRelease(input.declaration, 'first-host'),
        project: config.project,
      },
      args: rest,
      ...(input.node.targetRoot === undefined
        ? {}
        : { targetRoot: input.node.targetRoot }),
    });
    if (result.status !== 'ready') process.exitCode = 1;
    return;
  }
  await assertRunnerInside(config);
  if (command === 'deploy') {
    /* Only `deploy deployment-install` runs on the node (`releaseCommandHalf`). */
    process.exitCode = await runDeploymentInstallCli(
      config,
      rest.slice(1),
      input.node.targetRoot,
    );
    return;
  }
  const capabilities: RunnerContext['capabilities'] = {
    runner: runnerOf(config),
    ...(input.node.targetRoot === undefined ? {} : { targetRoot: input.node.targetRoot }),
  };
  if (command === 'release-run') {
    const [engineCommand = ''] = rest;
    if (!isReleaseEngineCommand(engineCommand))
      throw new ReleaseUsageError(
        `release-run needs an engine command, not ${JSON.stringify(engineCommand)}`,
        input.usage,
      );
    await (input.deps?.engine ?? runReleaseEngineCli)(
      config.project,
      config.projectRoot,
      rest,
      capabilities,
    );
    return;
  }
  await (input.deps?.engine ?? runReleaseEngineCli)(
    config.project,
    config.projectRoot,
    input.args,
    capabilities,
  );
}

/** `releases`, `rollback`, `env`, `setup`: unified project operator CLI commands. */
export async function dispatchProjectCliCommand(
  input: ReleaseCommandDispatch & {
    config: ReleaseDeployConfig<RepositoryReleaseProject>;
  },
): Promise<void> {
  const [command, ...rest] = input.args;
  if (command === 'releases') {
    process.exitCode = await runDevkitReleasesCommand({
      config: input.config,
      args: rest,
      node: input.node,
      write: input.write,
    });
    return;
  }
  if (command === 'rollback') {
    process.exitCode = await runDevkitRollbackCommand({
      config: input.config,
      args: rest,
      node: input.node,
      write: input.write,
      ...(input.writeError ? { writeError: input.writeError } : {}),
    });
    return;
  }
  if (command === 'env') {
    const declared = await declaredEnvNamesOf(
      input.declaration,
      input.config.project,
      input.projectRoot,
    );
    process.exitCode = await runDevkitEnvCommand({
      cwd: input.projectRoot,
      args: rest,
      projectContext: {
        projectRoot: input.projectRoot,
        project: input.config.project,
        declaredSecrets: declared.declaredSecrets,
        declaredPlain: declared.declaredPlain,
      },
      node: input.node,
      write: input.write,
    });
    return;
  }
  if (command === 'setup') {
    process.exitCode = await runDevkitSetupCommand({
      declaration: input.declaration,
      config: input.config,
      args: rest,
      node: input.node,
      ...(input.deps?.deploy ? { deploy: input.deps.deploy } : {}),
      ...(input.declaration.deployObserver
        ? { observer: input.declaration.deployObserver }
        : {}),
      write: input.write,
      ...(input.writeError ? { writeError: input.writeError } : {}),
    });
  }
}
