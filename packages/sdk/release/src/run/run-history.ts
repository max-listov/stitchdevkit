import path from 'node:path';
import { z } from 'zod';
import { accountRunProgressRoot } from '../../../src/run-progress-store.ts';
import { readRuns } from '../../../src/run-record.ts';
import { runsByRepository } from '../../../src/run-repository.ts';
import { flakesOf, RunFlakeSchema } from '../../../src/run-same-files.ts';
import {
  RunTimeSchema,
  type RunTimesRead,
  UsualRunTimeSchema,
  usualRunTime,
} from '../../../src/run-times.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { resolveNodeQueueState } from '../node/run-policy.ts';

/** Where the progress and the times of this node's runs are kept, for every reader of them. */
export async function nodeRunProgressRoot(profileFile?: string): Promise<string> {
  const queue = await resolveNodeQueueState(profileFile);
  return queue === null
    ? await accountRunProgressRoot()
    : path.join(queue.stateRoot, 'run-progress');
}

/** The finished runs of one label in one repository of a project, and how long such a run usually takes. */
export const NodeRunHistorySchema = z.strictObject({
  label: z.string().min(1),
  project: z.string().min(1).nullable(),
  /** The repository they were in; `null` where no passport names one, or for runs kept without it. */
  repository: z.string().min(1).nullable(),
  /** Newest first. */
  runs: z.array(RunTimeSchema),
  /** Every kept run of the label, of which `runs` may be the asked part. */
  totalRuns: z.int().min(0),
  /** When the first kept run of the label started: what ran before it is not known. */
  oldestStartedAt: UtcInstantSchema,
  /** The kept runs reach a bound of what is kept, so earlier ones may have been dropped. */
  olderMayBeDropped: z.boolean(),
  /** The median of the last twenty passed runs; `null` with fewer than three. */
  usual: UsualRunTimeSchema.nullable(),
  /** The runs of the asked period that ended otherwise than the last one on the same files, newest first. */
  flakes: z.array(RunFlakeSchema),
  /** Kept lines this version cannot read. */
  unreadable: z.int().min(0),
});
export type NodeRunHistory = z.infer<typeof NodeRunHistorySchema>;

/** The runs of a label, apart for each repository; lines nobody can read are told once. */
const eachRepository = (read: RunTimesRead): RunTimesRead[] =>
  runsByRepository(read.runs).map((runs, index) => ({
    ...read,
    runs,
    unreadable: index === 0 ? read.unreadable : 0,
  }));

function historyOf(
  read: RunTimesRead,
  asked: { limit?: number; since?: Date; until?: Date },
): NodeRunHistory | null {
  const newest = read.runs.at(-1);
  if (newest === undefined) return null;
  const since = asked.since?.getTime() ?? Number.NEGATIVE_INFINITY;
  const until = asked.until?.getTime() ?? Number.POSITIVE_INFINITY;
  /* A run belongs to every period it ran in, however little of it. */
  const runs = read.runs.filter(
    ({ startedAt, finishedAt }) =>
      Date.parse(finishedAt) >= since && Date.parse(startedAt) < until,
  );
  if (runs.length === 0) return null;
  const period = new Set(runs.map(({ id }) => id));
  const { label, project } = newest;
  return {
    label,
    project,
    repository: read.runs.findLast((run) => run.repository !== null)?.repository ?? null,
    runs: runs.reverse().slice(0, asked.limit),
    totalRuns: read.runs.length,
    oldestStartedAt:
      read.runs.map(({ startedAt }) => startedAt).sort()[0] ?? newest.startedAt,
    olderMayBeDropped: read.full,
    usual: usualRunTime(read.runs),
    /* The run before a flake may be older than the period. */
    flakes: flakesOf(read.runs)
      .filter(({ id }) => period.has(id))
      .reverse(),
    unreadable: read.unreadable,
  };
}

/**
 * The finished runs this node remembers, one entry for each label, project and repository, the last run first.
 *
 * Runs of `devkit run`, gates and checks are kept for 90 days, at most two thousand for a label, with the time
 * and outcome of every step they declared, who started them, how long they waited and what they spent. A
 * run that was stopped or killed is among them as `aborted`; one that still runs is not. With `since` and
 * `until` an entry holds the runs of that period and an entry without one is left out. A label nobody
 * ran is an empty list; a period before every `oldestStartedAt` is not known, which is not the same as
 * quiet, and a call without `since` tells it. A store that cannot be read is thrown and is not an empty history.
 */
export async function readNodeRunHistory(
  input: {
    label?: string;
    /** `null` is the runs that belong to no project; every project without it. */
    project?: string | null;
    /** The newest runs of each entry; `usual` is of all of them. */
    limit?: number;
    /** The runs that ended at this instant or after it. */
    since?: Date;
    /** The runs that started before this instant. */
    until?: Date;
    profileFile?: string;
    progressRoot?: string;
  } = {},
): Promise<NodeRunHistory[]> {
  const { label, project, since } = input;
  const root = input.progressRoot ?? (await nodeRunProgressRoot(input.profileFile));
  const read = await readRuns(root, {
    ...(label !== undefined && project !== undefined ? { key: { label, project } } : {}),
    ...(since === undefined ? {} : { since }),
  });
  return read
    .flatMap(eachRepository)
    .flatMap((entry) => historyOf(entry, input) ?? [])
    .filter(
      (entry) =>
        (label === undefined || entry.label === label) &&
        (project === undefined || entry.project === project),
    )
    .sort((left, right) =>
      (right.runs[0]?.finishedAt ?? '').localeCompare(left.runs[0]?.finishedAt ?? ''),
    );
}
