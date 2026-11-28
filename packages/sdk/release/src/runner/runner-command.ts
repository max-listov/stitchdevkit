import type { ReleaseProject } from '../contract/project.ts';

/** What a runner command is given: the project it acts on and the words after its name. */
export interface RunnerContext {
  project: ReleaseProject;
  projectRoot: string;
  /** The whole argument list; `args[0]` is the command's own name. */
  args: string[];
  capabilities: {
    /** The runner a deploy packages; a runner of its own is the program executing this. */
    runnerEntrypoint?: string;
  };
}

export type RunnerCommand = (context: RunnerContext) => Promise<void>;
