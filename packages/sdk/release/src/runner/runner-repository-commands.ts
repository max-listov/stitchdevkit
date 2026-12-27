import { z } from 'zod';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import { isRepositoryEpochArgs } from '../epochs/repo-args.ts';
import { RELEASE_CHECK_USAGE } from '../release/command-usages.ts';
import { releaseRunnerProgram } from './release-runner-program.ts';
import { ReleaseUsageError } from './release-usage-error.ts';
import { type RepositoryRunnerContext, runnerOfContext } from './runner-command.ts';

export const DevkitCheckOutputSchema = z.strictObject({
  schema: z.literal('devkit-check/v1'),
  status: z.enum(['passed', 'failed']),
  projectId: z.string().min(1),
  error: z.string().min(1).optional(),
});
type DevkitCheckOutput = z.infer<typeof DevkitCheckOutputSchema>;

/** A command of the repository half: it is given a project bound to no node, and reads none. */
type RepositoryRunnerCommand = (context: RepositoryRunnerContext) => Promise<void>;

/**
 * The commands that prove a working tree from the repository alone, before anything is bound to
 * a node. Their context holds the repository half of the project, so the compiler, not a review,
 * says that none of them reads a fact only the node can answer.
 */
// load-on-demand: repository command handlers load only when called so `repositoryCommandOf` stays lightweight in `project-command-half.ts`.
export const REPOSITORY_COMMANDS = {
  explain: async ({ project, projectRoot, args, capabilities }) => {
    const wantsHelp = args.includes('--help') || args.includes('-h');
    const { runExplainCommand } = await loadOnDemand(
      () => import('../release/project-explain-cli.ts'),
    );
    const extras = wantsHelp
      ? {}
      : {
          capability: await (
            await loadOnDemand(() => import('../system/execution-capability.ts'))
          ).readExecutionCapability({ project }),
          trafficSwitching: await (
            await loadOnDemand(() => import('../release/project-explain-traffic.ts'))
          ).explainedTrafficSwitching({ project }),
        };
    await runExplainCommand({
      args,
      project,
      projectRoot,
      componentGraph: capabilities.componentGraph,
      ...extras,
      write: capabilities.write,
    });
  },
  check: async (context) => {
    const { project, projectRoot, args } = context;
    const options = args.slice(1);
    if (options.includes('--help') || options.includes('-h')) {
      console.log(RELEASE_CHECK_USAGE);
      return;
    }
    const json = options.includes('--json');
    const restOptions = options.filter((opt) => opt !== '--json');
    if (restOptions.length > 0)
      throw new ReleaseUsageError(
        `check accepts no options: ${restOptions.join(' ')}`,
        RELEASE_CHECK_USAGE,
      );
    const runner = runnerOfContext(context);
    const [{ runReleaseCheck }, { withRunnerNodeRunPlace }] = await Promise.all([
      loadOnDemand(() => import('../release/check.ts')),
      loadOnDemand(() => import('./runner-run-place.ts')),
    ]);
    const execute = () =>
      withRunnerNodeRunPlace({
        projectId: project.id,
        command: 'release-check',
        args,
        invocation: releaseRunnerProgram({ project, projectRoot, ...runner }).invocation,
        action: () => runReleaseCheck({ project, projectRoot, ...runner }),
      });
    if (!json) {
      await execute();
      return;
    }
    try {
      const { withDiagnosticCommandOutput } = await loadOnDemand(
        () => import('../engine/command-output.ts'),
      );
      await withDiagnosticCommandOutput(execute);
      const payload: DevkitCheckOutput = DevkitCheckOutputSchema.parse({
        schema: 'devkit-check/v1',
        status: 'passed',
        projectId: project.id,
      });
      console.log(JSON.stringify(payload, null, 2));
    } catch (error) {
      console.log(
        JSON.stringify(
          DevkitCheckOutputSchema.parse({
            schema: 'devkit-check/v1',
            status: 'failed',
            projectId: project.id,
            error: error instanceof Error ? error.message : String(error),
          }),
          null,
          2,
        ),
      );
      process.exitCode = 1;
    }
  },
  gate: async (context) => {
    const { runRepositoryGate } = await loadOnDemand(() => import('./runner-gate.ts'));
    await runRepositoryGate(context);
  },
  epoch: async ({ projectRoot, args, capabilities }) => {
    const { runRepositoryEpochCli } = await loadOnDemand(
      () => import('../epochs/repo-cli.ts'),
    );
    process.exitCode = await runRepositoryEpochCli({
      projectRoot,
      args: args.slice(1),
      write: capabilities.write,
    });
  },
} satisfies Record<string, RepositoryRunnerCommand>;

type RepositoryCommandName = keyof typeof REPOSITORY_COMMANDS;

/**
 * Whether a command line runs from the repository half: `explain`, `check`, `gate`,
 * `epoch due`, `epoch init`, and `epoch --help`. `explain --node` and host-reading
 * `epoch status|check|context|open` ask the node, so they stay on the release-machine half.
 */
export function repositoryCommandOf(
  args: readonly string[],
): RepositoryCommandName | null {
  const [command] = args;
  if (
    command === 'explain' &&
    (!args.includes('--node') || args.includes('--help') || args.includes('-h'))
  )
    return command;
  if (command === 'check') return command;
  if (command === 'gate') return 'gate';
  if (isRepositoryEpochArgs(args)) return 'epoch';
  return null;
}
