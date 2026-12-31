import type { RunBatch } from '../../release/src/run/run-batch.ts';
import type { StepOutputObserver, StepRefusalObserver } from '../../src/step-output.ts';
import type { ProcessEnvironment } from './cli-context.ts';
import type { ReleaseHistoryReader } from './release-history-requirements.ts';
import type { DevkitTaskOutput, TaskAnswer } from './task-answer.ts';

export interface TaskCliIo {
  readonly cwd: string;
  readonly environment: ProcessEnvironment;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** The text of `--text -`; the input of the process by default. */
  readonly readInput?: () => Promise<string>;
  /** Where the records of runs are; the node's own by default. */
  readonly progressRoot?: string;
  /** The release history `published` asks; the one of this machine by default. */
  readonly readReleases?: ReleaseHistoryReader;
  /** The open batches of the node; those of this machine by default. */
  readonly batches?: readonly Pick<RunBatch, 'repository' | 'project' | 'list'>[];
  readonly onStepOutput?: StepOutputObserver;
  readonly onStepRefusal?: StepRefusalObserver;
}

/** What a command found or changed, for `--json` and as lines. */
export interface Told {
  readonly answers: TaskAnswer[];
  readonly lines: string[];
  readonly more?: Pick<
    DevkitTaskOutput,
    'settled' | 'lists' | 'carried' | 'shippable' | 'installed' | 'liveNumbers'
  >;
  /** Something it was asked about is not so yet, or nobody knows. */
  readonly waits?: boolean;
}
