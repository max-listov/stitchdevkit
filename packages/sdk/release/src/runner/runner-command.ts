import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import type { ReleaseProject, RepositoryReleaseProject } from '../contract/project.ts';
import type { ProjectRetiredHandoffTarget } from '../deployment/project-retired-handoff.ts';
import type { ComponentGraph } from '../plan/component-plan.ts';

/** What a runner command is given: the project it acts on and the words after its name. */
export interface RunnerContext {
  project: ReleaseProject;
  projectRoot: string;
  /** The whole argument list; `args[0]` is the command's own name. */
  args: string[];
  capabilities: {
    /**
     * The runner a deploy packages: a runner file, or the one DevKit generates from the
     * declaration. Absent, the program executing this is its own runner.
     */
    runner?: RunnerOfContext;
    /** The environment that says where the command runs (a hosted runner's identity); the process's by default. */
    environment?: Readonly<Record<string, string | undefined>>;
    /** In-process override for retired-deployment handoff probing during tests. */
    retiredDeploymentHandoff?: ProjectRetiredHandoffTarget;
    /** Component graph from the deploy configuration, forwarded to `explain`. */
    componentGraph?: ComponentGraph;
    /** Output sink for repository commands; `console.log` by default. */
    write?: (line: string) => void;
    /** The root the node's policy and apps profile live under; `/` (or `DEVKIT_NODE_ROOT`) by default. */
    targetRoot?: string;
    /** Local operator state root for source-gate proofs and caches; `operatorStateRoot()` by default. */
    operatorStateRoot?: string;
  };
}

/** A command of the repository half: the same context, with a project bound to no node. */
export type RepositoryRunnerContext = Omit<RunnerContext, 'project'> & {
  project: RepositoryReleaseProject;
};

export type RunnerOfContext = Pick<ReleaseDeployConfig, 'runnerEntrypoint'> &
  Partial<Pick<ReleaseDeployConfig, 'generatedRunner'>>;

export type RunnerCommand = (context: RunnerContext) => Promise<void>;

/** The runner of a command's context, as a deploy configuration names it. */
export function runnerOfContext(context: RepositoryRunnerContext): RunnerOfContext {
  return context.capabilities.runner ?? { runnerEntrypoint: Bun.main };
}
