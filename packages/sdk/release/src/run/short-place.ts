import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import type { RunTime } from '../../../src/run-times.ts';
import type { RunAdmissionRegistry } from './admission-registry.ts';
import { RunWorkloadError } from './workload/errors.ts';

/**
 * A place beside the ordinary ones, for a run known to be short.
 *
 * With every place held by checks of half an hour, a build of two minutes waited for them in the same
 * line. It passes them here: it takes no ordinary place, so it moves nobody back, and it ends before
 * the next long run would have begun. A run cannot say of itself that it is short: only the finished
 * runs say it, those of the very same command first and those of its label while the command is new.
 *
 * One passed run of the command is enough, and then most of its last ones decide. A wrong guess costs
 * little: past the limit the run counts as a long one (`shortPlacesOf`). A wrong refusal costs an hour in
 * the line, and it came just when the place was needed: on a loaded machine one lint of a minute took
 * four, and that one run kept the next ten among the long ones.
 */
export const SHORT_RUN_SECONDS = 180;
/** Whether a holder of the short place still is a short run: past the limit it counts as a long one. */
export const isWithinShortPlace = (elapsedMs: number): boolean =>
  elapsedMs <= SHORT_RUN_SECONDS * 1_000;
/** The runs it takes where one says too little: passed ones of a label, long ones of a command that never passed. */
const SHORT_RUNS_TELLING = 3;
/** How many of its last runs are looked at: most of them have to be inside the limit. */
const SHORT_RUN_LAST = 10;

/** A run may need somewhat more than its last ones did, and a sample a second misses the very top. */
const SHORT_RUN_MEMORY_MARGIN = 1.25;

/** What the last runs of a short one say of the next. */
export interface KnownShortRun {
  /** The most memory they were measured at, with a margin; `null` when none of them was measured. */
  readonly memoryBytes: number | null;
}

/** What the finished runs say of a run: what it needs as a short one, or why it is not known to be one. */
export type RunLength =
  | { readonly short: KnownShortRun; readonly whyLong: null }
  | { readonly short: null; readonly whyLong: string };

const isOver = ({ durationMs }: RunTime): boolean =>
  durationMs > SHORT_RUN_SECONDS * 1_000;
/** The last runs that say how long it takes: one that broke off inside the limit says nothing of it. */
const tellingOf = (runs: readonly RunTime[]): RunTime[] =>
  runs.filter((run) => run.status === 'passed' || isOver(run)).slice(-SHORT_RUN_LAST);
const isMostlyShort = (telling: readonly RunTime[]): boolean =>
  telling.filter(isOver).length * 2 < telling.length;
const isLong = (whyLong: string): RunLength => ({ short: null, whyLong });

/**
 * Whether the run of this command is short, and what it needs; or why it goes as a long one.
 *
 * The runs of the command itself answer as soon as one of them passed, or a few went over the limit,
 * whatever their end. One that went over and failed is as likely a loaded machine as a long command, and it
 * does not outweigh what the label knows. Until then the label answers: a path or a digest in the arguments
 * makes a new command each time, and an earlier DevKit kept no command. The commands of a label may differ,
 * so a few of them have to have passed.
 */
export function knownShort(runs: readonly RunTime[], command: string): RunLength {
  const own = runs.filter((run) => run.command === command);
  const ownTelling = tellingOf(own);
  const byCommand =
    own.some(({ status }) => status === 'passed') ||
    ownTelling.length >= SHORT_RUNS_TELLING;
  const passed = runs.filter(({ status }) => status === 'passed').length;
  if (!byCommand && passed < SHORT_RUNS_TELLING)
    return isLong(
      `no run of this command passed yet, and its label has ${passed} of the ${SHORT_RUNS_TELLING} passed runs it takes`,
    );
  const telling = byCommand ? ownTelling : tellingOf(runs);
  if (!isMostlyShort(telling))
    return isLong(
      `${telling.length === 1 ? 'the only finished run' : `${telling.filter(isOver).length} of the last ${telling.length} runs`} of ${byCommand ? 'this command' : 'its label'} took over ${SHORT_RUN_SECONDS / 60} min`,
    );
  const peaksOf = (some: readonly RunTime[]) =>
    some.slice(-SHORT_RUN_LAST).flatMap(({ usage }) => usage?.peakMemoryBytes ?? []);
  const ownPeaks = peaksOf(own);
  const peaks = ownPeaks.length > 0 || byCommand ? ownPeaks : peaksOf(runs);
  return {
    short: {
      memoryBytes:
        peaks.length === 0
          ? null
          : Math.ceil(Math.max(...peaks) * SHORT_RUN_MEMORY_MARGIN),
    },
    whyLong: null,
  };
}

/** What a run known to be short asks with. */
export interface ShortRunRequest {
  /** How many places the node keeps for short runs (the setting `short-places`). */
  readonly places: number;
  /** Why the machine cannot give it the memory it needs now, or `null`; asked under the lock. */
  readonly memoryRefusal: () => Promise<string | null>;
}

/*
 * Who holds the short place, beside the registry of holders: the registry is read strictly by every
 * DevKit installed on the node. An older one counts such a run as one more holder.
 */
const ShortPlaceSchema = z.object({
  schema: z.literal('run-short-place/v1'),
  held: z.array(z.uuid()),
});

const shortPlaceFile = (stateRoot: string): string =>
  path.join(stateRoot, 'run-short-place.json');

/** The admissions given the short place; a caller keeps those that are alive. */
export async function readShortPlace(stateRoot: string): Promise<string[]> {
  const file = shortPlaceFile(stateRoot);
  const raw = await readFile(file, 'utf8').catch((cause: unknown) => {
    if (isMissing(cause)) return null;
    throw new RunWorkloadError(
      'run-short-place-unreadable',
      'the short place IO failed',
      {
        cause,
      },
    );
  });
  if (raw === null) return [];
  const parsed = ShortPlaceSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success)
    throw new RunWorkloadError(
      'run-short-place-unreadable',
      `${file} is not run-short-place/v1`,
      { cause: parsed.error },
    );
  return parsed.data.held;
}

/** Under the admission lock and before the admission it names is written. */
export async function writeShortPlace(
  stateRoot: string,
  held: readonly string[],
): Promise<void> {
  await writeFileAtomic(
    shortPlaceFile(stateRoot),
    `${JSON.stringify(ShortPlaceSchema.parse({ schema: 'run-short-place/v1', held }), null, 2)}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

type Holder = RunAdmissionRegistry['admissions'][number];

/** The runs that were given a short place, and what they leave of the places. */
export interface ShortPlaces {
  /** Every living run that was given one. */
  readonly given: readonly Holder[];
  /** The ones inside the limit: they take no ordinary place. */
  readonly within: readonly Holder[];
  /** How many of the short places are taken. */
  readonly taken: number;
}

/**
 * A run that outlasts the limit is a long one from then on: it counts as a holder of an ordinary
 * place, so the short runs have theirs again, but no sooner than the node is back to its number of
 * runs. So a run that was not short after all neither blocks them nor adds itself to the load.
 */
export function shortPlacesOf(node: {
  living: readonly Holder[];
  held: readonly string[];
  concurrentRuns: number;
  now: Date;
}): ShortPlaces {
  const given = node.living.filter(({ admissionId }) => node.held.includes(admissionId));
  const within = given.filter(({ admittedAt }) =>
    isWithinShortPlace(node.now.getTime() - Date.parse(admittedAt)),
  );
  const above = node.living.length - within.length - node.concurrentRuns;
  const outlasted = given.length - within.length;
  return {
    given,
    within,
    taken: within.length + Math.min(outlasted, Math.max(0, above)),
  };
}

/** Whether a short run may start now beside the ordinary places, or what it waits for. */
export async function askShortPlace(
  request: ShortRunRequest,
  { given, taken }: ShortPlaces,
): Promise<string | null> {
  if (taken >= request.places)
    return `the short place is held by ${given.map(({ label }) => JSON.stringify(label)).join(', ')}`;
  return request.memoryRefusal();
}
