import { z } from 'zod';
import type { StepOutputObserver } from '../../../src/step-output.ts';
import { describeWaitingRun } from '../run/run-describe-command.ts';
import { MOST_RUN_TASKS, parseStepNames, runTaskList } from '../run/run-description.ts';
import { RunTaskSchema } from '../run/run-origin.ts';
import { RunWorkloadError } from '../run/workload/errors.ts';
import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';
import {
  NodeCliUsageError,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from './release/cli-arguments.ts';
import { resolveNodeQueueState } from './run-policy.ts';

/** The answer of `node-run-queue describe --json`: what the run says of itself now. */
export const NodeRunDescribeResultSchema = z.strictObject({
  schema: z.literal('node-run-describe/v1'),
  waitId: z.uuid(),
  label: z.string().min(1),
  tasks: z.array(RunTaskSchema),
  steps: z.array(z.string().min(1)),
});

/** `--task` stands once for each task; the other options are read as every node command reads them. */
function takeTasks(args: readonly string[]): { tasks: string[]; rest: string[] } {
  const tasks: string[] = [];
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg !== '--task') {
      rest.push(arg);
      continue;
    }
    const task = RunTaskSchema.safeParse(args[++index]);
    if (!task.success || task.data.startsWith('--'))
      throw new NodeCliUsageError('--task is a reference without spaces', null);
    tasks.push(task.data);
  }
  return { tasks: runTaskList(tasks), rest };
}

/** The run does not wait: the change came too late, which is an answer and no failure. */
const NOT_WAITING_EXIT = 3;
const NOT_WAITING = new Set(['run-describe-started', 'run-describe-target-not-found']);

/** `devkit queue describe`: another description for a run that waits. */
export async function describeRunCommand(
  args: readonly string[],
  on: {
    profileFile: string | undefined;
    write: (line: string) => void;
    writeError: (line: string) => void;
    onStepOutput?: StepOutputObserver;
  },
): Promise<number> {
  const { tasks, rest } = takeTasks(args);
  const options = parseFixedNodeReleaseArguments(
    rest,
    { '--run': 'string', '--steps': 'string', '--json': 'flag' },
    'describe',
  );
  const run = nodeOption(z.string().trim().min(1), options, '--run');
  const named = nodeOption(z.string().optional(), options, '--steps');
  const steps = named === undefined ? undefined : parseStepNames(named);
  if (steps === null)
    throw new NodeCliUsageError(
      '--steps are different names of 1 to 200 characters',
      null,
    );
  if (tasks.length > MOST_RUN_TASKS)
    throw new NodeCliUsageError(`--task names at most ${MOST_RUN_TASKS} tasks`, null);
  if (tasks.length === 0 && steps === undefined)
    throw new NodeCliUsageError(
      'name what the run is for with --task, --steps or both',
      null,
    );
  const node = await resolveNodeQueueState(on.profileFile);
  if (node === null) {
    on.onStepOutput?.({ status: 'unmanaged' });
    on.write('run-queue-unmanaged: this machine declares no run places');
    return 1;
  }
  let described: Awaited<ReturnType<typeof describeWaitingRun>>;
  try {
    described = await describeWaitingRun({
      stateRoot: node.stateRoot,
      run,
      ...(tasks.length === 0 ? {} : { tasks }),
      ...(steps === undefined ? {} : { steps }),
    });
  } catch (error) {
    if (!(error instanceof RunWorkloadError) || !NOT_WAITING.has(error.code)) throw error;
    on.onStepOutput?.({ status: 'not-waiting' });
    on.writeError(sanitizeTerminalText(error.message));
    return NOT_WAITING_EXIT;
  }
  const { waitId, label, description } = described;
  const { names } = description.steps;
  on.onStepOutput?.({
    status: 'described',
    tasks: description.tasks.length,
    steps: names.length,
  });
  on.write(
    options['--json'] === true
      ? JSON.stringify(
          NodeRunDescribeResultSchema.parse({
            schema: 'node-run-describe/v1',
            waitId,
            label,
            tasks: description.tasks,
            steps: names,
          }),
        )
      : sanitizeTerminalText(
          `✓ ${label} waits on in its place${names.length === 0 ? '' : `: ${names.join(', ')}`}${description.tasks.length === 0 ? '' : `, for ${description.tasks.join(', ')}`}`,
        ),
  );
  return 0;
}
