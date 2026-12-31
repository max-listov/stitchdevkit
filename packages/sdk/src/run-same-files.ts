import { z } from 'zod';
import type { RunTime } from './run-times.ts';
import { UtcInstantSchema } from './wire-primitives.ts';

/*
 * What the finished runs of a label say of the very files they ran on: that such files are known to fail, and
 * that the outcome changed while the files did not.
 */

/** The files a run was started on; `null` for one on a build made earlier, or when nobody could tell. */
const treeOf = ({ revision, sourcesAt }: RunTime): string | null =>
  sourcesAt === null ? (revision?.tree ?? null) : null;

/** Two runs of one command on the same files, one after the other, of which one passed and one failed. */
export const RunFlakeSchema = z.strictObject({
  /** The later of them, by its `id`. */
  id: z.uuid(),
  earlierId: z.uuid(),
  at: UtcInstantSchema,
  /** How the later one ended. */
  status: z.enum(['passed', 'failed']),
});
export type RunFlake = z.infer<typeof RunFlakeSchema>;

/** Every time the outcome changed and the files did not; `runs` is of one label, oldest first. */
export function flakesOf(runs: readonly RunTime[]): RunFlake[] {
  const last = new Map<string, RunTime>();
  const flakes: RunFlake[] = [];
  for (const run of runs) {
    const { id, status, finishedAt, command, cwd } = run;
    const tree = treeOf(run);
    if (status === 'aborted' || tree === null || command === null) continue;
    const work = JSON.stringify([command, cwd, tree]);
    const earlier = last.get(work);
    if (earlier !== undefined && earlier.status !== status)
      flakes.push({ id, earlierId: earlier.id, at: finishedAt, status });
    last.set(work, run);
  }
  return flakes;
}

/** What the later run of a flake says of itself; `null` for every other run. */
export function describeFlake(runs: readonly RunTime[], id: string): string | null {
  const flake = flakesOf(runs).find((one) => one.id === id);
  const earlier = runs.find((run) => run.id === flake?.earlierId);
  return flake === undefined || earlier === undefined
    ? null
    : `flake: it ${flake.status}, and it ${earlier.status} at ${earlier.finishedAt} on the same files`;
}

/** The last run on exactly these files when it failed; `null` when it passed, and when there was none. */
export function failedOn(runs: readonly RunTime[], tree: string): RunTime | null {
  const last = runs.findLast((run) => run.status !== 'aborted' && treeOf(run) === tree);
  return last?.status === 'failed' ? last : null;
}
