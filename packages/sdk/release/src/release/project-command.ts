import { loadOnDemand } from '../../../src/load-on-demand.ts';
import { releaseDeclarationOf } from '../app/app-module.ts';
import { type AppTreeSnapshot, AppTreeSnapshotSchema } from '../app/app-tree-snapshot.ts';
import {
  bindEnvironmentOf,
  extractEnvironmentFlag,
  isValidEnvironmentName,
  targetEnvironmentOf,
} from '../app/release-env-flag.ts';
import { formatCliError, suggestNextCommand } from '../cli/errors.ts';
import type { GeneratedReleaseRunner } from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { isReleaseRefusal, ReleaseRefusal } from '../contract/release-refusal.ts';
import { withDiagnosticCommandOutput } from '../engine/command-output.ts';
import type { runDeployCli } from '../runner/deploy.ts';
import { ReleaseUsageError } from '../runner/release-usage-error.ts';
import type { runReleaseEngineCli } from '../runner/runner.ts';
import type { withRunnerNodeRunPlace } from '../runner/runner-run-place.ts';
import {
  nodeConfig,
  releaseCommandHalf,
  releaseMachineConfig,
} from './project-command-half.ts';
import {
  offlineReleaseSubcommandHelp,
  releaseProjectUsage,
} from './project-command-usage.ts';
import {
  type ReleaseDeployConfigOptions,
  type ReleaseProjectDeclaration,
  releaseDeployConfigOf,
  resolveRunnerPath,
} from './project-declaration.ts';
import type { ReleaseNodeBindingContext } from './project-node-binding.ts';

/**
 * Every release command of a project, from the one runner it keeps.
 *
 * A managed application used to carry five more files beside its declaration —
 * a deploy entry, a bundle entry, a deploy configuration, an adoption entry and
 * a first-host entry — each a line or two handing the declaration to a DevKit
 * function. The runner does that for all of them. The runner stays because the node
 * executes a bundle that must import the declaration statically, and its directory is
 * what marks a change as a change to the release control plane.
 *
 * This module reads the command line; `project-command-half.ts` says which half of the
 * release the command runs from and binds the project to it; `project-command-dispatch.ts`
 * runs it.
 */
export async function runReleaseProjectCommand(input: {
  declaration: ReleaseProjectDeclaration;
  projectRoot: string;
  args: string[];
  runner?: string;
  artifactRoot?: string;
  /** Set by `devkit release`: the project keeps no runner file, and DevKit generates it. */
  generatedRunner?: GeneratedReleaseRunner;
  /** Target deployment environment pinned inside a generated runner bundle. */
  environment?: string;
  /** Set by the runner generated for a node: what the declaration's expansion read of the repository. */
  appTree?: AppTreeSnapshot;
  write?: (line: string) => void;
  /** Where the deployment binding lives and how a bound node is asked. */
  node?: ReleaseNodeBindingContext;
  /** Where a refusal of the command line goes; standard error by default. */
  writeError?: (text: string) => void;
  /**
   * Set by a runner that is the process itself (the generated one): every failure ends the command
   * as a written refusal and exit 1 instead of an uncaught throw. Uncaught, Bun prints the line of
   * the bundled runner it stopped on (minified code) before the reason; a defect keeps its stack.
   */
  reportFailures?: boolean;
  /** The operator's deploy, engine and node run place; the real ones by default. */
  deps?: {
    deploy?: typeof runDeployCli;
    engine?: typeof runReleaseEngineCli;
    runPlace?: typeof withRunnerNodeRunPlace;
  };
}): Promise<void> {
  const write = input.write ?? console.log;
  const writeError = input.writeError ?? console.error;
  const { normalized: usageRunner } = resolveRunnerPath(input.projectRoot, input.runner);
  const usage = releaseProjectUsage(
    input.generatedRunner ? 'devkit release' : `bun ${usageRunner}`,
  );
  const extractedEnv = extractEnvironmentFlag(input.args);
  const commandArgs = extractedEnv.error === undefined ? extractedEnv.args : input.args;
  const [command = '', ...rest] = commandArgs;
  if (command === '--help' || command === '-h' || command === 'help') {
    write(usage);
    return;
  }
  const subcommandHelp = offlineReleaseSubcommandHelp(command, rest);
  if (subcommandHelp !== null) {
    write(subcommandHelp);
    return;
  }
  try {
    if (extractedEnv.error !== undefined) {
      throw new ReleaseUsageError(extractedEnv.error, usage);
    }
    if (command === '') throw new ReleaseUsageError('name a command', usage);
    refuseReleaseProfileOptions(commandArgs);
    if (input.environment !== undefined && !isValidEnvironmentName(input.environment)) {
      throw new ReleaseRefusal(
        'runner-environment-mismatch',
        `invalid pinned runner environment: ${JSON.stringify(input.environment)}`,
      );
    }
    const bindEnvironment = bindEnvironmentOf(commandArgs);
    const requestedEnvironment = targetEnvironmentOf(extractedEnv);
    if (input.environment !== undefined) {
      const conflicting =
        extractedEnv.environment !== undefined &&
        extractedEnv.environment !== input.environment
          ? extractedEnv.environment
          : bindEnvironment !== undefined && bindEnvironment !== input.environment
            ? bindEnvironment
            : undefined;
      if (conflicting !== undefined) {
        throw new ReleaseRefusal(
          'runner-environment-mismatch',
          `this release runner was built for environment ${input.environment}, not ${conflicting}; run devkit release -e ${conflicting} <command> instead`,
        );
      }
    }
    if (
      extractedEnv.environment !== undefined &&
      bindEnvironment !== undefined &&
      extractedEnv.environment !== bindEnvironment
    ) {
      throw new ReleaseRefusal(
        'deployment-binding-environment-undeclared',
        `conflicting environment arguments: -e ${extractedEnv.environment} and bind ${bindEnvironment}`,
      );
    }
    const targetEnvironment = requestedEnvironment ?? input.environment;
    const declaration = await releaseDeclarationOf(input.declaration, input.projectRoot, {
      ...(targetEnvironment !== undefined ? { environment: targetEnvironment } : {}),
      ...(input.appTree !== undefined
        ? { appTree: AppTreeSnapshotSchema.parse(input.appTree) }
        : {}),
    });
    const project = declaredProject(declaration);
    const declaredEnv =
      project === null
        ? undefined
        : resolveReleaseObservationIdentity(project)?.environment;
    if (
      input.environment !== undefined &&
      declaredEnv !== undefined &&
      declaredEnv !== input.environment
    ) {
      throw new ReleaseRefusal(
        'runner-environment-mismatch',
        `${project?.id ?? 'project'} declares environment ${declaredEnv}, not pinned runner environment ${input.environment}`,
      );
    }
    if (extractedEnv.environment !== undefined) {
      if (declaredEnv !== undefined && declaredEnv !== extractedEnv.environment) {
        throw new ReleaseRefusal(
          'deployment-binding-environment-undeclared',
          `${project?.id ?? 'project'} releases environment ${declaredEnv}, not ${extractedEnv.environment}; use devkit.config.ts (defineApp) to target multiple environments with -e <env>`,
        );
      }
    }
    const dispatch = () =>
      dispatchByHalf({ ...input, declaration, args: commandArgs, usage, write });
    /* With --json the document is all of standard output: what the work echoes goes beside it. */
    await (asksForJson(commandArgs) ? withDiagnosticCommandOutput(dispatch) : dispatch());
  } catch (error) {
    /* A refusal with its action is one line plus Next command; a command line the runner cannot read, its usage. */
    if (isReleaseRefusal(error)) {
      writeError(
        formatCliError({
          command: command || 'release',
          message: error.message,
          nextCommand: suggestNextCommand(command || 'release', error),
        }).trimEnd(),
      );
      process.exitCode = 1;
      return;
    }
    if (error instanceof ReleaseUsageError) {
      writeError(`error: ${error.reason}\n\n${error.usage}`);
      process.exitCode = 2;
      return;
    }
    if (!input.reportFailures || !(error instanceof Error)) throw error;
    writeError(
      formatCliError({
        command: command || 'release',
        message:
          error.name === 'Error'
            ? error.message
            : (error.stack ?? `${error.name}: ${error.message}`),
        nextCommand: suggestNextCommand(command || 'release', error),
      }).trimEnd(),
    );
    process.exitCode = 1;
  }
}

/**
 * `--profile` and `--env` chose a release profile, which is gone. Every command refuses them by
 * name before anything is read or asked, rather than one taking them silently and another
 * failing on them after it has asked the node.
 */
function refuseReleaseProfileOptions(args: readonly string[]): void {
  const named = args.filter((arg) => /^--(profile|env)(=|$)/u.test(arg));
  if (named.length === 0) return;
  throw new ReleaseRefusal(
    'release-profile-removed',
    `${named.join(', ')} chose a release profile, and release profiles are gone: the environment is the declaration's deployment.environment (one declaration per environment), the node is bound once with devkit bind <environment> --node <ssh alias>, and the node answers its roots and environment file itself. Drop the option.`,
  );
}

/** Whether the command itself is asked for JSON; after `--` the words belong to another program. */
function asksForJson(args: readonly string[]): boolean {
  const own = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
  return own.includes('--json');
}

function declaredProject(
  declaration: ReleaseProjectDeclaration,
): RepositoryReleaseProject | null {
  return (
    declaration.managedApplicationRelease?.project ??
    declaration.staticSiteRelease?.project ??
    declaration.releaseDeployConfig?.project ??
    null
  );
}

async function dispatchByHalf(
  input: Parameters<typeof runReleaseProjectCommand>[0] & {
    usage: string;
    write: (line: string) => void;
  },
): Promise<void> {
  const half = releaseCommandHalf(input.args, input.declaration, input.usage);
  const dispatch = { ...input, node: input.node ?? {} };
  if (half === 'declaration') {
    // load-on-demand: declaration commands (`bind`, `desktop`) are loaded only when invoked so node runner calls skip them.
    const { dispatchDeclarationCommand } = await loadOnDemand(
      () => import('./project-command-dispatch.ts'),
    );
    await dispatchDeclarationCommand({
      ...dispatch,
      project: declaredProject(input.declaration),
    });
    return;
  }
  const options: ReleaseDeployConfigOptions = {
    ...(input.runner !== undefined ? { runner: input.runner } : {}),
    ...(input.artifactRoot !== undefined ? { artifactRoot: input.artifactRoot } : {}),
    ...(input.generatedRunner !== undefined
      ? { generatedRunner: input.generatedRunner }
      : {}),
  };
  const config = releaseDeployConfigOf(input.declaration, input.projectRoot, options);
  if (half === 'repository') {
    // load-on-demand: repository commands (`check`, `gate`, `explain`, `adopt`) are loaded only when invoked.
    const { dispatchRepositoryCommand } = await loadOnDemand(
      () => import('./project-command-dispatch.ts'),
    );
    await dispatchRepositoryCommand({ ...dispatch, config });
    return;
  }
  if (half === 'launch-diff') {
    // load-on-demand: `launch-diff` is an operator command and never runs inside a node release invocation.
    const { runLaunchDiffCommand } = await loadOnDemand(
      () => import('../launch-diff/command.ts'),
    );
    process.exitCode = await runLaunchDiffCommand({
      config,
      args: input.args.slice(1),
      write: input.write,
      node: dispatch.node,
    });
    return;
  }
  if (half === 'project-cli') {
    // load-on-demand: operator CLI commands (`releases`, `rollback`, `env`, `setup`) are loaded only when invoked.
    const { dispatchProjectCliCommand } = await loadOnDemand(
      () => import('./project-command-dispatch.ts'),
    );
    await dispatchProjectCliCommand({ ...dispatch, config });
    return;
  }
  if (half === 'release-machine') {
    // load-on-demand: release-machine commands (`deploy`, `bundle`, `epoch`, `explain --node`) are loaded only when invoked.
    const { dispatchReleaseMachineCommand } = await loadOnDemand(
      () => import('./project-command-dispatch.ts'),
    );
    await dispatchReleaseMachineCommand({
      ...dispatch,
      ...(await releaseMachineConfig({
        config,
        args: input.args,
        context: dispatch.node,
      })),
    });
    return;
  }
  const bound = await nodeConfig({ config, args: input.args, context: dispatch.node });
  // load-on-demand: node engine dispatch loads only when a node command executes.
  const { dispatchNodeCommand } = await loadOnDemand(
    () => import('./project-command-dispatch.ts'),
  );
  await dispatchNodeCommand({ ...dispatch, config: bound.config, args: bound.args });
}
