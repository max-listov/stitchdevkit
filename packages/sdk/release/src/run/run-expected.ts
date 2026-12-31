import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';

/**
 * What the finished runs say of one that waits or works now, beside its entry in the line or its place.
 *
 * A file of its own (`expected-<id>.json` under `run-places/`), as every record there is: the line and
 * the registry are read strictly by every DevKit installed on the node, and none of them needs to know
 * this to stay in order (`run-line-order.ts`).
 */
const RunExpectedSchema = z.object({
  schema: z.literal('run-expected/v1'),
  id: z.uuid(),
  /** How long such a run usually takes; `null` when too few of them are known. */
  usualMs: z.int().min(0).nullable(),
  /** Known to be short (`short-place.ts`). */
  short: z.boolean(),
  /** Why it goes as a long run; `null` for a short one, and in a record that does not say. */
  whyLong: z.string().min(1).nullable().default(null),
  /** How many short runs took an ordinary place while this one was the next long one. */
  passed: z.int().min(0),
  /**
   * It takes the place of the resource it needs, and no ordinary one (`resource-place.ts`). A DevKit that
   * knows no such place leaves it out.
   */
  resourcePlace: z.boolean().optional(),
  /** The deliveries it names (`--delivery`), by which one of them may put it first (`delivery-turn.ts`). */
  deliveries: z.array(z.uuid()).default([]),
  /**
   * The memory it needs and since when that is not free (`memory-turn.ts`); `null` while nothing is known to be
   * missing. A DevKit that lets nobody pass such a run leaves it out.
   */
  shortOfMemory: z
    .object({ since: UtcInstantSchema, bytes: z.int().positive() })
    .nullable()
    .optional(),
  /**
   * The memory a run that has its place was let in by, on a node without budgets: what it does not hold of it yet
   * is not free for the next one (`promised-memory.ts`).
   */
  needsBytes: z.int().positive().optional(),
});
export type RunExpected = Omit<
  z.infer<typeof RunExpectedSchema>,
  'schema' | 'id' | 'resourcePlace' | 'shortOfMemory'
> & {
  readonly resourcePlace: boolean;
  readonly shortOfMemory: { readonly since: string; readonly bytes: number } | null;
  /** Read from the record of a DevKit that counts every holder as one of an ordinary place. */
  readonly countsEveryHolder?: true;
  /** Read from the record of a DevKit that waits behind a run whose memory is not free. */
  readonly knowsNoMemoryTurn?: true;
};

/** What a run says of itself when it asks; the rest is counted while it waits. */
export type RunExpectation = Omit<RunExpected, 'passed' | 'shortOfMemory' | 'needsBytes'>;

/** Of a run nobody knows anything about. */
export const NOTHING_EXPECTED: RunExpected = {
  usualMs: null,
  short: false,
  whyLong: null,
  passed: 0,
  resourcePlace: false,
  deliveries: [],
  shortOfMemory: null,
};

function expectedFile(stateRoot: string, id: string): string {
  return path.join(stateRoot, 'run-places', `expected-${z.uuid().parse(id)}.json`);
}

/** Written beside the launcher or waiter record of the same id, in the directory that record made. */
export async function writeRunExpected(
  stateRoot: string,
  id: string,
  {
    countsEveryHolder,
    knowsNoMemoryTurn,
    resourcePlace,
    shortOfMemory,
    ...expected
  }: RunExpected,
): Promise<void> {
  const record = RunExpectedSchema.parse({
    schema: 'run-expected/v1',
    id,
    ...expected,
    /* A newer DevKit that counts a run past an older one does not make it newer. */
    ...(countsEveryHolder ? {} : { resourcePlace }),
    ...(knowsNoMemoryTurn ? {} : { shortOfMemory }),
  });
  await writeFileAtomic(
    expectedFile(stateRoot, id),
    `${JSON.stringify(record, null, 2)}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

/**
 * The record of a waiter or a holder; `null` for one an earlier DevKit wrote. A record that does not
 * parse is read as that too: it orders the line and says a time, and neither may stop every run.
 */
export async function readRunExpected(
  stateRoot: string,
  id: string,
): Promise<RunExpected | null> {
  const raw = await readFile(expectedFile(stateRoot, id), 'utf8').catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  const parsed = raw === null ? null : RunExpectedSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed?.success) return null;
  const { schema: _schema, id: _id, resourcePlace, shortOfMemory, ...said } = parsed.data;
  return {
    ...said,
    resourcePlace: resourcePlace ?? false,
    shortOfMemory: shortOfMemory ?? null,
    ...(resourcePlace === undefined ? { countsEveryHolder: true as const } : {}),
    ...(shortOfMemory === undefined ? { knowsNoMemoryTurn: true as const } : {}),
  };
}

/** The records of a whole line, by the id of the waiter; one without a record is not in it. */
export async function readLineExpected(
  stateRoot: string,
  line: readonly { waitId: string }[],
): Promise<Map<string, RunExpected>> {
  const read = await Promise.all(
    line.map(async ({ waitId }) => ({
      waitId,
      expected: await readRunExpected(stateRoot, waitId),
    })),
  );
  return new Map(
    read.flatMap(({ waitId, expected }) =>
      expected === null ? [] : [[waitId, expected] as const],
    ),
  );
}

/**
 * What a run of the line says of itself as it asks, written where it differs from what it said before: runs of
 * its command finish while it sleeps, and by them it may be light now. Judged by two records it would give way
 * to a run that gives way to it, and the resource both wait for would stand free. What was counted of it while
 * it waited stays.
 */
export async function sayExpectedAnew(
  stateRoot: string,
  line: ReadonlyMap<string, RunExpected>,
  own: { readonly waitId: string; readonly expected: RunExpectation },
): Promise<ReadonlyMap<string, RunExpected>> {
  const { waitId, expected } = own;
  const before = line.get(waitId) ?? NOTHING_EXPECTED;
  const now: RunExpected = {
    ...NOTHING_EXPECTED,
    ...expected,
    passed: before.passed,
    shortOfMemory: before.shortOfMemory,
  };
  if (line.has(waitId) && Bun.deepEquals(before, now)) return line;
  await writeRunExpected(stateRoot, waitId, now);
  return new Map([...line, [waitId, now]]);
}

export async function removeRunExpected(stateRoot: string, id: string): Promise<void> {
  await rm(expectedFile(stateRoot, id), { force: true });
}
