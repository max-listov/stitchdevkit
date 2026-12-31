import { appendFile, chmod, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { ActorSchema } from './actor.ts';
import { readBoundedRegularBytes } from './bounded-file.ts';
import { canonicalDigest } from './canonical-json.ts';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { orNullWhenAbsent } from './fs-presence.ts';
import { parseJsonOrNull } from './json-text.ts';
import {
  RunProgressKindSchema,
  RunProgressStepStatusSchema,
  type RunProgressVisibility,
} from './run-progress-contract.ts';
import { runProgressModes } from './run-progress-files.ts';
import { repositoryAt, runsOfRepository } from './run-repository.ts';
import { RunUsageSchema } from './run-usage.ts';
import { UtcInstantSchema } from './wire-primitives.ts';
import { WorktreeRevisionSchema } from './worktree-revision.ts';

/*
 * How long the runs of a label took, kept past the run.
 *
 * `run-progress/<id>.json` answers for a quarter of an hour and `history/<digest>.json` holds the last
 * success of one plan, so a run that took four times longer than the others could be seen and no longer
 * asked which step it was. Each finished run is one line in the file of its label and project. The
 * folder stands inside `history/`, whose readers take only `*.json`: a DevKit installed earlier on the
 * same node refuses a name it does not know in the progress folder itself.
 */
const TIMES_DIRECTORY = path.join('history', 'runs');
const KEPT_MS = 90 * 24 * 60 * 60 * 1_000;
const KEPT_RUNS = 2_000;
const KEPT_BYTES = 4 * 1_024 * 1_024;
/** A file is rewritten once it is a half over a bound, not at every run past it. */
const SLACK = 1.5;
/** A file rewritten to a bound is a little short of it: the next line or run did not fit. */
const NEARLY = 0.9;
const MAX_FILE_BYTES = 64 * 1_024 * 1_024;

export const RunTimeStepSchema = z.object({
  name: z.string().min(1).max(200),
  wave: z.int().min(1),
  /** `running` is the step an aborted run was cut at, `pending` one that never started. */
  status: RunProgressStepStatusSchema,
  startedAt: UtcInstantSchema.nullable().default(null),
  finishedAt: UtcInstantSchema.nullable().default(null),
  durationMs: z.int().min(0).nullable(),
});
export type RunTimeStep = z.infer<typeof RunTimeStepSchema>;

const SPOKEN_WORD = {
  words: z.string().trim().min(1).max(512),
  source: z.string().trim().min(1).max(512),
};

/** The word a run asks to start out of turn by: what was said, and the message or recording it is in. */
export const OutOfTurnWordSchema = z.object({
  ...SPOKEN_WORD,
  /** It was said of one run, not of the job the project is doing. */
  once: z.literal(true).optional(),
});
export type OutOfTurnWord = z.infer<typeof OutOfTurnWordSchema>;

/** The word a run did start by. */
export const OutOfTurnGrantSchema = z.object({
  ...SPOKEN_WORD,
  /** Until when the project may start other runs by it; `null` for a word of one run. */
  until: UtcInstantSchema.nullable().default(null),
});
export type OutOfTurnGrant = z.infer<typeof OutOfTurnGrantSchema>;

export const describeOutOfTurn = ({ words, source, until }: OutOfTurnGrant): string =>
  `out of turn on the word in ${source}, ${until === null ? 'for one run' : `good until ${until}`}: ${words}`;

/** A shared resource a run used and did not name with `--needs`. */
export const UndeclaredResourceSchema = z.object({
  resource: z.string().min(1).max(200),
  /** How long it was seen waiting for it inside its place; `null` when no wait was seen. */
  waitedMs: z.int().min(0).nullable(),
});
export type UndeclaredResource = z.infer<typeof UndeclaredResourceSchema>;

export const describeUndeclaredResource = ({
  resource,
  waitedMs,
}: UndeclaredResource): string =>
  `used "${resource}" without --needs ${resource}: ${
    waitedMs === null
      ? 'no wait for it was seen'
      : `waited for it at least ${formatRunSeconds(waitedMs)} while holding its place`
  }`;

/** A stretch of the time a run waited for its place, with what it waited for. */
const RunWaitSchema = z.object({
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  /** The shared resource it needed; `null`: a place. */
  resource: z.string().min(1).max(200).nullable().default(null),
  /**
   * The runs that held it, or the one that was before this run in the line. `null`: not known, as when the
   * memory of the machine was short. A holder without a name took it outside the line.
   */
  holders: z
    .array(
      z.object({
        /** Its `id` as a finished run; `null` for one that had no place yet. */
        id: z.uuid().nullable(),
        label: z.string().min(1).max(200).nullable(),
        project: z.string().min(1).max(200).nullable(),
        deliveries: z.array(z.uuid()).default([]),
      }),
    )
    .nullable(),
});
export type RunWait = z.infer<typeof RunWaitSchema>;

/**
 * One finished run. `steps` is empty for a command that declared no plan. `null` is what was not
 * measured or not named, and is every field of a run an earlier DevKit kept without it.
 */
export const RunTimeSchema = z.object({
  schema: z.literal('run-time/v1'),
  id: z.uuid(),
  /** The run this one was started inside; what it spent is a part of what that one spent. */
  parentId: z.uuid().nullable().default(null),
  /** The publication it was a stage of: the `invocationId` of `readNodePublications`. */
  releaseId: z.uuid().nullable().default(null),
  label: z.string().min(1).max(200),
  project: z.string().min(1).max(200).nullable(),
  /** Working directory (checkout root) the run was started in, or `null` when unrecorded. */
  cwd: z.string().min(1).max(4096).nullable().default(null),
  /** The repository it was in, as the passport there calls it; `null` where none does, or when unrecorded. */
  repository: z.string().min(1).max(200).nullable().default(null),
  kind: RunProgressKindSchema.nullable(),
  /** `aborted`: stopped from outside before it ended, by its operator, a signal or a kill. */
  status: z.enum(['passed', 'failed', 'aborted']),
  /** Who started it. `{ kind: 'unknown' }`: it was asked, and nothing in the environment said. */
  actor: ActorSchema.nullable().default(null),
  /** The task it was for, as the caller named it (`--task`). */
  task: z.string().min(1).max(200).nullable().default(null),
  /** The other tasks of a run that was for several. */
  moreTasks: z.array(z.string().min(1).max(200)).default([]),
  /** The deliveries it named (`--delivery`), by the `id` of `readNodeDeliveries`. */
  deliveries: z.array(z.uuid()).default([]),
  /** When it asked for its place: until `startedAt` it waited. `null` for a run that takes none. */
  queuedAt: UtcInstantSchema.nullable().default(null),
  /** What it waited for, in order and without gaps; empty when it got its place at once, `null`: not known. */
  waited: z.array(RunWaitSchema).nullable().default(null),
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  durationMs: z.int().min(0),
  failedStep: z.string().min(1).max(200).nullable(),
  steps: z.array(RunTimeStepSchema),
  usage: RunUsageSchema.nullable().default(null),
  /** The code it ran on, as it was when the run started. */
  revision: WorktreeRevisionSchema.nullable().default(null),
  /** When the code it ran on was taken, as its launcher said; `null`: it read the tree from its start on. */
  sourcesAt: UtcInstantSchema.nullable().default(null),
  /**
   * Whether a step that failed says so when the run goes on after it. `false`: in a run that failed, a step
   * that passed is only one that was got past.
   */
  stepsJudged: z.boolean().default(false),
  /** The digest of the command it ran, by which its other runs are told from another command of the label. */
  command: z.string().min(1).max(200).nullable().default(null),
  /** It ran in the place kept for short runs, beside the ordinary ones. */
  shortPlace: z.boolean().default(false),
  /** It ran in the place of the resource it needed, and held no ordinary one; omitted when it did not. */
  resourcePlace: z.literal(true).optional(),
  /** The word it started out of turn by; `null` for a run that took its place in turn. */
  outOfTurn: OutOfTurnGrantSchema.nullable().default(null),
  /** `null`: nobody looked, because the node names no shared resource or the system cannot be asked. */
  undeclaredResources: z.array(UndeclaredResourceSchema).nullable().default(null),
  /**
   * How much of the room a Mac has for compressed memory was taken, from 0 to 1; at 1 macOS stops. Omitted for a run
   * without a place in a queue, on a machine without this figure and in the record of an earlier DevKit. `null`: it
   * could not be measured.
   */
  compressedMemory: z
    .object({
      /** As it was given its place. */
      atStart: z.number().min(0).nullable(),
      /** The most while it worked. */
      most: z.number().min(0).nullable(),
      /** When the run was stopped to keep the machine up; omitted for one that was not. */
      stoppedAt: z.number().min(0).optional(),
    })
    .optional(),
});
export type RunTime = z.infer<typeof RunTimeSchema>;

interface RunTimesKey {
  readonly label: string;
  readonly project: string | null;
}

export interface RunTimesRead {
  /** Oldest first, in the order they ended. */
  readonly runs: readonly RunTime[];
  /** Lines that hold no record this version reads. */
  readonly unreadable: number;
  /** The kept runs reach a bound of what is kept, so older ones may have been dropped. */
  readonly full: boolean;
}

function timesFile(root: string, { label, project }: RunTimesKey): string {
  return path.join(root, TIMES_DIRECTORY, `${canonicalDigest({ label, project })}.jsonl`);
}

async function readTimesFile(file: string): Promise<RunTimesRead & { bytes: number }> {
  const bytes = await orNullWhenAbsent(() =>
    readBoundedRegularBytes(file, MAX_FILE_BYTES, { sharedInode: true }),
  );
  if (bytes === null) return { runs: [], unreadable: 0, full: false, bytes: 0 };
  /* A run is kept by its plan and then by its place, which knows more of it: the last line is the run. */
  const kept = new Map<string, RunTime>();
  let unreadable = 0;
  for (const line of new TextDecoder().decode(bytes).split('\n')) {
    if (line === '') continue;
    const read = RunTimeSchema.safeParse(parseJsonOrNull(line));
    if (read.success) kept.set(read.data.id, read.data);
    else unreadable += 1;
  }
  const runs = [...kept.values()].sort((left, right) =>
    left.finishedAt.localeCompare(right.finishedAt),
  );
  const [oldest] = runs;
  const newest = runs.at(-1);
  /* Runs are dropped when one is kept, by its own time, so the newest says how old is too old. */
  const full =
    runs.length >= KEPT_RUNS ||
    bytes.byteLength > KEPT_BYTES * NEARLY ||
    (oldest !== undefined &&
      newest !== undefined &&
      Date.parse(newest.finishedAt) - Date.parse(oldest.finishedAt) > KEPT_MS * NEARLY);
  return { runs, unreadable, full, bytes: bytes.byteLength };
}

/** The runs of one label of one project; `project: null` is the runs that belong to none. */
export async function readRunTimes(
  root: string,
  key: RunTimesKey,
): Promise<RunTimesRead> {
  const { runs, unreadable, full } = await readTimesFile(timesFile(root, key));
  return { runs, unreadable, full };
}

/**
 * Every label that has runs, each with its own; a label of two projects is two entries. With `since`
 * the labels nobody has run after it are not read at all.
 */
export async function readAllRunTimes(
  root: string,
  since?: Date,
): Promise<RunTimesRead[]> {
  const directory = path.join(root, TIMES_DIRECTORY);
  const names = (await orNullWhenAbsent(() => readdir(directory))) ?? [];
  const read = await Promise.all(
    names
      .filter((name) => name.endsWith('.jsonl'))
      .sort()
      .map(async (name) => {
        const file = path.join(directory, name);
        const stats = since && (await orNullWhenAbsent(() => stat(file)));
        return since && (!stats || stats.mtimeMs < since.getTime())
          ? { runs: [], unreadable: 0, full: false }
          : await readTimesFile(file);
      }),
  );
  return read
    .filter(({ runs, unreadable }) => runs.length > 0 || unreadable > 0)
    .map(({ runs, unreadable, full }) => ({ runs, unreadable, full }));
}

/** The newest runs that fit every bound, as the lines of a file. */
function keptLines(runs: readonly RunTime[], nowMs: number): string {
  const lines: string[] = [];
  let bytes = 0;
  for (const run of runs.toReversed()) {
    const line = `${JSON.stringify(run)}\n`;
    bytes += Buffer.byteLength(line);
    const old = nowMs - Date.parse(run.finishedAt) > KEPT_MS;
    if (old || lines.length === KEPT_RUNS || bytes > KEPT_BYTES) break;
    lines.push(line);
  }
  return lines.reverse().join('');
}

/** Labels nobody has run for as long as a run is kept; a label may be made for one run. */
async function sweepLabels(directory: string, nowMs: number): Promise<void> {
  for (const name of await readdir(directory)) {
    const file = path.join(directory, name);
    const stats = await orNullWhenAbsent(() => stat(file));
    if (stats?.isFile() && nowMs - stats.mtimeMs > KEPT_MS)
      await orNullWhenAbsent(() => unlink(file));
  }
}

/**
 * Keep the time of a finished run, and answer with the runs of its label, this one last.
 *
 * One `append` writes the whole line, so two runs that end together both stand in the file. Only the
 * rewrite that drops old lines can lose one that ends at the same moment, and it comes once in a
 * thousand runs. The file is written by every account of the node's group.
 */
export async function keepRunTime(
  root: string,
  run: RunTime,
  visibility: RunProgressVisibility,
): Promise<RunTimesRead> {
  const record = RunTimeSchema.parse({
    ...run,
    repository: run.repository ?? (run.cwd === null ? null : await repositoryAt(run.cwd)),
  });
  const nowMs = Date.parse(record.finishedAt);
  const modes = runProgressModes(visibility);
  const mode = visibility === 'group' ? 0o660 : modes.file;
  const file = timesFile(root, record);
  const directory = path.dirname(file);
  const fresh = (await orNullWhenAbsent(() => stat(file))) === null;
  if (fresh) {
    await mkdirExactMode(directory, { mode: modes.directory, recursive: true });
    await sweepLabels(directory, nowMs);
  }
  await appendFile(file, `${JSON.stringify(record)}\n`, { mode });
  if (fresh) await chmod(file, mode);
  const { runs, unreadable, full, bytes } = await readTimesFile(file);
  const oldest = runs[0];
  if (
    bytes > KEPT_BYTES * SLACK ||
    runs.length > KEPT_RUNS * SLACK ||
    (oldest && nowMs - Date.parse(oldest.finishedAt) > KEPT_MS * SLACK)
  )
    await writeFileAtomic(file, keptLines(runs, nowMs), { mode, durability: 'none' });
  return { runs, unreadable, full };
}

/** How many of the last passed runs say what is usual. */
const USUAL_RUNS = 20;
/** With fewer there is no usual time, only the runs themselves. */
const USUAL_LEAST = 3;
/** Slower than usual is half as long again, and by an amount a person would notice. */
const SLOWER_BY = 1.5;
const SLOWER_LEAST_MS = 1_000;

export const UsualRunTimeSchema = z.strictObject({
  durationMs: z.int().min(0),
  /** The passed runs the medians are of. */
  runs: z.int().min(USUAL_LEAST),
  steps: z.array(z.strictObject({ name: z.string(), durationMs: z.int().min(0) })),
});
export type UsualRunTime = z.infer<typeof UsualRunTimeSchema>;

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = sorted.length >> 1;
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 === 1
    ? upper
    : Math.round(((sorted[middle - 1] ?? upper) + upper) / 2);
}

/** The median of the last passed runs, whole and by step; `null` while there are too few. */
export function usualRunTime(runs: readonly RunTime[]): UsualRunTime | null {
  const passed = runs.filter(({ status }) => status === 'passed').slice(-USUAL_RUNS);
  if (passed.length < USUAL_LEAST) return null;
  const steps = new Map<string, number[]>();
  for (const run of passed)
    for (const { name, status, durationMs } of run.steps)
      if (status === 'passed' && durationMs !== null)
        steps.set(name, [...(steps.get(name) ?? []), durationMs]);
  return {
    durationMs: median(passed.map(({ durationMs }) => durationMs)),
    runs: passed.length,
    steps: [...steps]
      .filter(([, durations]) => durations.length >= USUAL_LEAST)
      .map(([name, durations]) => ({ name, durationMs: median(durations) })),
  };
}

const isSlower = (durationMs: number, usualMs: number): boolean =>
  durationMs > usualMs * SLOWER_BY && durationMs - usualMs >= SLOWER_LEAST_MS;

/** The steps of a run that took longer than they usually do, the largest excess first. */
export function slowerSteps(
  run: RunTime,
  usual: UsualRunTime,
): { name: string; durationMs: number; usualMs: number }[] {
  const usually = new Map(usual.steps.map(({ name, durationMs }) => [name, durationMs]));
  return run.steps
    .flatMap(({ name, durationMs }) => {
      const usualMs = usually.get(name);
      return durationMs !== null && usualMs !== undefined && isSlower(durationMs, usualMs)
        ? [{ name, durationMs, usualMs }]
        : [];
    })
    .sort(
      (left, right) =>
        right.durationMs - right.usualMs - (left.durationMs - left.usualMs),
    );
}

export function formatRunSeconds(durationMs: number): string {
  if (durationMs < 60_000) return `${(durationMs / 1_000).toFixed(1)} s`;
  const seconds = Math.round(durationMs / 1_000);
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

/** The one line a run ends with: how long it took, how long it usually takes, and what was slower. */
export function describeRunTime(runs: readonly RunTime[], id: string): string | null {
  const at = runs.findIndex((run) => run.id === id);
  const run = runs[at];
  if (run === undefined) return null;
  const took = `run time: ${formatRunSeconds(run.durationMs)}${run.status === 'passed' ? '' : `, ${run.status}`}`;
  const usual = usualRunTime(runsOfRepository(runs.slice(0, at), run.repository));
  if (usual === null) return took;
  const line = `${took}, usually ${formatRunSeconds(usual.durationMs)} (median of ${usual.runs} runs)`;
  if (!isSlower(run.durationMs, usual.durationMs)) return line;
  const steps = slowerSteps(run, usual)
    .slice(0, 2)
    .map(
      ({ name, durationMs, usualMs }) =>
        `${name} ${formatRunSeconds(durationMs)}, usually ${formatRunSeconds(usualMs)}`,
    );
  return `${line}; slower than usual${steps.length === 0 ? '' : `: ${steps.join('; ')}`}`;
}
