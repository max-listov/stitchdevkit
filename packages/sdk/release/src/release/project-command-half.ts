import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import type {
  ReachableReleaseProject,
  ReleaseProject,
  RepositoryReleaseProject,
} from '../contract/project.ts';
import type { DeploymentFactsRead } from '../deployment/node-facts.ts';
import { ReleaseCommandSchema } from '../engine/release-command-name.ts';
import { ReleaseUsageError } from '../runner/release-usage-error.ts';
import { isReleaseEngineCommand } from '../runner/runner.ts';
import { repositoryCommandOf } from '../runner/runner-repository-commands.ts';
import type { NodeAsk } from '../transports/node-ask.ts';
import { type ReleaseProjectDeclaration, requireRelease } from './project-declaration.ts';
import {
  nodeProject,
  type ReleaseNodeBindingContext,
  releaseMachineProject,
} from './project-node-binding.ts';

/**
 * Which half of a release a command runs from.
 *
 * - `declaration`: the declaration alone, no project (`bind`, `desktop`).
 * - `repository`: the repository half; it reads no fact of a machine (`explain`, `check`,
 *   `gate`, `epoch due`, `epoch init`, `adopt`).
 * - `release-machine`: the release machine, bound through its deployment binding to the node it
 *   reaches (`deploy`, `bundle`, `epoch status|check|context|open`, `explain --node`, a site's `first-host`).
 * - `node`: the node itself, bound by its own profile (`first-host` of an application,
 *   `deploy deployment-install`, `release-run` and every command of the engine).
 */
type ReleaseCommandHalf =
  | 'declaration'
  | 'repository'
  | 'launch-diff'
  | 'project-cli'
  | 'release-machine'
  | 'node';

const RELEASE_MACHINE_COMMANDS: ReadonlySet<string> = new Set([
  'explain',
  'deploy',
  'bundle',
  'epoch',
]);

const ENGINE_ROLLBACK_FLAGS: ReadonlySet<string> = new Set([
  '--expected-current',
  '--node-runtime-base',
  '--node-state-root',
  '--node-profile-file',
  '--node-port-range',
  '--process-mode',
  '--public-verification',
  '--invocation-id',
]);

function isEngineRollbackInvocation(args: readonly string[]): boolean {
  return args.slice(1).some((token) => ENGINE_ROLLBACK_FLAGS.has(token));
}

export function releaseCommandHalf(
  args: readonly string[],
  declaration: ReleaseProjectDeclaration,
  usage: string,
): ReleaseCommandHalf {
  const [command = ''] = args;
  if (command === 'bind' || command === 'desktop') return 'declaration';
  if (command === 'launch-diff') return 'launch-diff';
  if (
    command === 'releases' ||
    command === 'env' ||
    command === 'setup' ||
    (command === 'rollback' && !isEngineRollbackInvocation(args))
  ) {
    return 'project-cli';
  }
  /* The node installs a published release from its own artifact store: nothing is reached. */
  if (command === 'deploy' && args[1] === 'deployment-install') return 'node';
  if (command === 'adopt' || repositoryCommandOf(args) !== null) return 'repository';
  if (command === 'first-host') {
    if (declaration.staticSiteRelease) return 'release-machine';
    /* A command the declaration cannot serve is refused before any node is read. */
    requireRelease(declaration, command);
    return 'node';
  }
  if (RELEASE_MACHINE_COMMANDS.has(command)) return 'release-machine';
  if (command === 'release-run' || isReleaseEngineCommand(command)) return 'node';
  throw new ReleaseUsageError(`unknown command: ${command}`, usage);
}

/** Whether a release-machine command runs in this checkout, where the node is this machine. */
function runsHere(
  args: readonly string[],
  config: ReleaseDeployConfig<RepositoryReleaseProject>,
): boolean {
  return args.includes('--local') || config.transport?.default === 'local';
}

/** The configuration of a release-machine command: bound to the node its binding names. */
export async function releaseMachineConfig(input: {
  config: ReleaseDeployConfig<RepositoryReleaseProject>;
  args: readonly string[];
  context: ReleaseNodeBindingContext;
}): Promise<{
  config: ReleaseDeployConfig<ReachableReleaseProject>;
  answer: DeploymentFactsRead;
  nodeAsk: NodeAsk;
}> {
  const { project, answer, node } = await releaseMachineProject({
    project: input.config.project,
    projectRoot: input.config.projectRoot,
    local: runsHere(input.args, input.config),
    context: input.context,
  });
  return { config: { ...input.config, project }, answer, nodeAsk: node };
}

/**
 * The configuration of a command on the node, and the words the engine is given.
 *
 * A release command of the engine is handed the node's apps root (`--node-runtime-base`) and
 * issues a root the node does not hold yet under it; every other command reads the root the
 * deployment has or will be issued, which is the same path.
 */
export async function nodeConfig(input: {
  config: ReleaseDeployConfig<RepositoryReleaseProject>;
  args: readonly string[];
  context: ReleaseNodeBindingContext;
}): Promise<{ config: ReleaseDeployConfig<ReleaseProject>; args: string[] }> {
  const { project, answer } = await nodeProject({
    project: input.config.project,
    context: input.context,
  });
  const engineArgs = input.args[0] === 'release-run' ? input.args.slice(1) : input.args;
  /* An install is handed the root the node registered, and refuses one it would only issue. */
  const installs = input.args[0] === 'deploy';
  const issues = !installs && ReleaseCommandSchema.safeParse(engineArgs[0]).success;
  const registered = issues || installs;
  const args =
    issues && !input.args.includes('--node-runtime-base')
      ? [
          ...input.args,
          '--node-runtime-base',
          answer.appsRoot,
          ...(answer.portRange
            ? ['--node-port-range', `${answer.portRange.from}-${answer.portRange.to}`]
            : []),
        ]
      : [...input.args];
  return {
    config: {
      ...input.config,
      project: registered ? project : { ...project, runtimeRoot: answer.deploymentRoot },
    },
    args,
  };
}
