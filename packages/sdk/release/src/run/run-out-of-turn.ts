import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { ActorSchema } from '../../../src/actor.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import {
  type OutOfTurnGrant,
  OutOfTurnGrantSchema,
  type OutOfTurnWord,
} from '../../../src/run-times.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { RunWorkloadError } from './workload/errors.ts';

/**
 * A run started at once by somebody's word, above the number of runs the node admits.
 *
 * A raise (`run-raises.ts`) gives the next free place, so with every place taken for half an hour the
 * raised run waits half an hour. Here the word is kept instead: a file of its own beside the queue
 * (`run-out-of-turn.json`), because the registry of holders is read strictly by every DevKit installed
 * on the node. An older one counts the run as a holder like any other and admits nobody until the
 * number of holders is under the limit again.
 *
 * The node cannot check that the word was given. It keeps the words, where they were said and who used
 * them, for good. A word names a job, not a run: a build is followed by its check and a red run by its
 * repeat, so the project it was first used for starts what the job needs until `until`, one run at a
 * time. A word said of one run gives one.
 */
const UsedWordSchema = z.object({
  ...OutOfTurnGrantSchema.shape,
  admissionId: z.uuid(),
  label: z.string().min(1),
  project: z.string().min(1).nullable(),
  actor: ActorSchema.nullable(),
  startedAt: UtcInstantSchema,
});
type UsedWord = z.infer<typeof UsedWordSchema>;

const UsedWordsSchema = z.object({
  schema: z.literal('run-out-of-turn/v1'),
  used: z.array(UsedWordSchema),
});

/** How long after its first run a word lets the project start others: a working day. */
export const WORD_OF_A_JOB_SECONDS = 28_800;

/** How many runs a node holds above its number: a second word waits, first in the line. */
export const RUNS_ABOVE_LIMIT = 1;

export function usedWordsFile(stateRoot: string): string {
  return path.join(stateRoot, 'run-out-of-turn.json');
}

/** Every word used on this node, oldest first. A file that does not parse is refused by name. */
export async function readUsedWords(stateRoot: string): Promise<UsedWord[]> {
  const file = usedWordsFile(stateRoot);
  const raw = await readFile(file, 'utf8').catch((cause: unknown) => {
    if (isMissing(cause)) return null;
    throw new RunWorkloadError('run-out-of-turn-unreadable', 'the words IO failed', {
      cause,
    });
  });
  if (raw === null) return [];
  const parsed = UsedWordsSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success)
    throw new RunWorkloadError(
      'run-out-of-turn-unreadable',
      `${file} is not run-out-of-turn/v1`,
      { cause: parsed.error },
    );
  return parsed.data.used;
}

async function writeUsedWords(stateRoot: string, used: UsedWord[]): Promise<void> {
  await writeFileAtomic(
    usedWordsFile(stateRoot),
    `${JSON.stringify(UsedWordsSchema.parse({ schema: 'run-out-of-turn/v1', used }), null, 2)}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

/** The word a held place was given by, or `null` for a place given in turn. */
export function wordOfHolder(
  used: readonly UsedWord[],
  admissionId: string,
): OutOfTurnGrant | null {
  const found = used.find((entry) => entry.admissionId === admissionId);
  return found === undefined
    ? null
    : { words: found.words, source: found.source, until: found.until };
}

/** The sources of the words that hold a place now. */
export function sourcesHeld(
  used: readonly UsedWord[],
  holders: ReadonlySet<string>,
): ReadonlySet<string> {
  return new Set(
    used.flatMap((entry) => (holders.has(entry.admissionId) ? [entry.source] : [])),
  );
}

/** Whether a word lets this run of this project start now, and until when it is good. */
export function judgeWord(input: {
  used: readonly UsedWord[];
  word: OutOfTurnWord;
  project: string | null;
  now: Date;
  /** The admissions alive now. */
  holders: ReadonlySet<string>;
}): { grant: OutOfTurnGrant } | { reason: string; detail: string } {
  const { used, word, project, now, holders } = input;
  const { words, source } = word;
  const [first] = used.filter((entry) => entry.source === source);
  if (first === undefined) {
    /* Runs of no project share no job, so such a run has the word to itself. */
    const until =
      word.once === true || project === null
        ? null
        : new Date(now.getTime() + WORD_OF_A_JOB_SECONDS * 1_000).toISOString();
    return { grant: { words, source, until } };
  }
  const { until } = first;
  if (until === null || word.once === true)
    return {
      reason: 'run-out-of-turn-spent',
      detail: `the word in ${source} gave ${until === null ? 'its one run' : 'a run'} at ${first.startedAt} to ${JSON.stringify(first.label)}; another run out of turn needs another word`,
    };
  if (first.project !== project)
    return {
      reason: 'run-out-of-turn-other-project',
      detail: `the word in ${source} was given for ${first.project}, and this run is of ${project ?? 'no project'}; it needs a word of its own`,
    };
  if (now.getTime() >= Date.parse(until))
    return {
      reason: 'run-out-of-turn-expired',
      detail: `the word in ${source} was good until ${until}; another run out of turn needs another word`,
    };
  if (sourcesHeld(used, holders).has(source))
    return {
      reason: 'run-out-of-turn-busy',
      detail: `another run by the word in ${source} is on the node, and runs of one word go one at a time`,
    };
  return { grant: { words, source, until } };
}

/** Under the admission lock and before the admission is written: a crash between loses the word, never doubles it. */
export async function spendWord(
  stateRoot: string,
  used: readonly UsedWord[],
  spent: UsedWord,
): Promise<void> {
  await writeUsedWords(stateRoot, [...used, spent]);
}

/** Give a word back with a place whose run never started. Under the admission lock. */
export async function returnWord(stateRoot: string, admissionId: string): Promise<void> {
  const used = await readUsedWords(stateRoot);
  const kept = used.filter((entry) => entry.admissionId !== admissionId);
  if (kept.length < used.length) await writeUsedWords(stateRoot, kept);
}

/** What a run asks with when it asks out of turn. */
export interface OutOfTurnRequest {
  word: OutOfTurnWord;
  /**
   * The memory a run above the limit needs on a node without budgets, where nothing else asks for
   * it; a node with an envelope judges the budget of every run beside another one.
   */
  memory?: {
    bytes: number;
    measureAvailableBytes: () => Promise<number>;
  };
}

/** The refusal of a run above the limit for want of memory, on a node without budgets. */
export async function outOfTurnMemoryRefusal(
  request: OutOfTurnRequest,
  /** How much of what is free belongs to the runs that work (`promised-memory.ts`). */
  promised: number,
): Promise<{ reason: string; detail: string } | null> {
  if (request.memory === undefined) return null;
  const free = await request.memory.measureAvailableBytes();
  const available = Math.max(0, free - promised);
  return available >= request.memory.bytes
    ? null
    : {
        reason: 'run-workload-headroom-insufficient',
        detail: `memory: available=${available} B; ${promised === 0 ? '' : `promised to the runs that work=${promised} B; `}requested=${request.memory.bytes} B; the run starts above the limit when it fits`,
      };
}
