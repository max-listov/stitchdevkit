import type { ProcessInstanceProbe } from './admission-process.ts';
import { withRunLine } from './admission-queue.ts';
import { readRunAdmissions } from './admission-registry.ts';
import {
  type RunDescription,
  readRunDescription,
  runTaskList,
  writeRunDescription,
} from './run-description.ts';
import { isRunNamed, waitingRunNamed } from './run-raise-command.ts';
import { RunWorkloadError } from './workload/errors.ts';

/**
 * Say anew what a waiting run is for: requests that came after it stood in the line join it, and its
 * row names them all. Its place in the line, its time and its budget stay. The run takes what is said
 * here when it starts, under the same lock, so a change is either in the run or refused: a run that has
 * its place already read its description, and a request that comes then needs a run of its own.
 */
export async function describeWaitingRun(
  input: {
    stateRoot: string;
    /** Its process or its id in the line. */
    run: string;
    /** Every task it is for now, in place of those it named; what is absent stays. */
    tasks?: readonly string[];
    steps?: readonly string[];
    signal?: AbortSignal;
    waitMs?: number;
  } & ProcessInstanceProbe,
): Promise<{ waitId: string; label: string; description: RunDescription }> {
  return withRunLine(input, async (waiters) => {
    const { admissions } = await readRunAdmissions(input.stateRoot);
    const waits = waiters.some((waiter) => isRunNamed(waiter, input.run));
    const started = admissions.find(({ pid }) => String(pid) === input.run);
    if (!waits && started !== undefined)
      throw new RunWorkloadError(
        'run-describe-started',
        `PID ${started.pid} ${JSON.stringify(started.label)} has its place and goes on with what it had: start another run for what came later`,
      );
    const { waitId, label } = waitingRunNamed(waiters, input.run, {
      absent: 'run-describe-target-not-found',
      several: 'run-describe-target-ambiguous',
    });
    const before = await readRunDescription(input.stateRoot, waitId);
    if (before === null)
      throw new RunWorkloadError(
        'run-describe-unsupported',
        `${JSON.stringify(label)} would not read a new description at its start: it waits by an earlier DevKit, or as a workload`,
      );
    if (input.steps !== undefined && before.steps.fixed)
      throw new RunWorkloadError(
        'run-describe-steps-fixed',
        `the steps of ${JSON.stringify(label)} are those of its --plan, --shards or --progress-total`,
      );
    const description: RunDescription = {
      tasks: input.tasks === undefined ? before.tasks : runTaskList(input.tasks),
      steps:
        input.steps === undefined ? before.steps : { names: input.steps, fixed: false },
    };
    await writeRunDescription(input.stateRoot, waitId, description);
    return { waitId, label, description };
  });
}
