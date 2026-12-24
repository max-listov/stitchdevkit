import path from 'node:path';
import { z } from 'zod';
import { accountRunProgressRoot } from '../../../src/run-progress-store.ts';
import {
  RunTimeSchema,
  type RunTimesRead,
  readAllRunTimes,
  readRunTimes,
  UsualRunTimeSchema,
  usualRunTime,
} from '../../../src/run-times.ts';
import { resolveNodeQueueState } from '../node/run-policy.ts';

/** Where the progress and the times of this node's runs are kept, for every reader of them. */
export async function nodeRunProgressRoot(profileFile?: string): Promise<string> {
  const queue = await resolveNodeQueueState(profileFile);
  return queue === null
    ? await accountRunProgressRoot()
    : path.join(queue.stateRoot, 'run-progress');
}

/** The finished runs of one label of one project, and how long such a run usually takes. */
export const NodeRunHistorySchema = z.strictObject({
  label: z.string().min(1),
  project: z.string().min(1).nullable(),
  /** Newest first. */
  runs: z.array(RunTimeSchema),
  /** Every kept run of the label, of which `runs` may be the newest part. */
  totalRuns: z.int().min(0),
  /** The median of the last twenty passed runs; `null` with fewer than three. */
  usual: UsualRunTimeSchema.nullable(),
  /** Kept lines this version cannot read. */
  unreadable: z.int().min(0),
});
export type NodeRunHistory = z.infer<typeof NodeRunHistorySchema>;

function historyOf(read: RunTimesRead, limit: number | undefined): NodeRunHistory | null {
  const newest = read.runs.at(-1);
  if (newest === undefined) return null;
  const { label, project } = newest;
  return {
    label,
    project,
    runs: read.runs.toReversed().slice(0, limit),
    totalRuns: read.runs.length,
    usual: usualRunTime(read.runs),
    unreadable: read.unreadable,
  };
}

/**
 * The finished runs this node remembers, one entry for each label and project, the last run first.
 *
 * Runs of `devkit run`, gates and checks are kept for 90 days, at most two thousand for a label, with the time
 * and outcome of every step they declared. A label nobody ran is an empty list; a store that cannot be
 * read is thrown and is not an empty history.
 */
export async function readNodeRunHistory(
  input: {
    label?: string;
    /** `null` is the runs that belong to no project; every project without it. */
    project?: string | null;
    /** The newest runs of each entry; `usual` is of all of them. */
    limit?: number;
    profileFile?: string;
    progressRoot?: string;
  } = {},
): Promise<NodeRunHistory[]> {
  const { label, project, limit } = input;
  const root = input.progressRoot ?? (await nodeRunProgressRoot(input.profileFile));
  const read =
    label !== undefined && project !== undefined
      ? [await readRunTimes(root, { label, project })]
      : await readAllRunTimes(root);
  return read
    .flatMap((entry) => historyOf(entry, limit) ?? [])
    .filter(
      (entry) =>
        (label === undefined || entry.label === label) &&
        (project === undefined || entry.project === project),
    )
    .sort((left, right) =>
      (right.runs[0]?.finishedAt ?? '').localeCompare(left.runs[0]?.finishedAt ?? ''),
    );
}
