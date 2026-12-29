import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';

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
  /** The deliveries it names (`--delivery`), by which one of them may put it first (`delivery-turn.ts`). */
  deliveries: z.array(z.uuid()).default([]),
});
export type RunExpected = Omit<z.infer<typeof RunExpectedSchema>, 'schema' | 'id'>;

/** Of a run nobody knows anything about. */
export const NOTHING_EXPECTED: RunExpected = {
  usualMs: null,
  short: false,
  whyLong: null,
  passed: 0,
  deliveries: [],
};

function expectedFile(stateRoot: string, id: string): string {
  return path.join(stateRoot, 'run-places', `expected-${z.uuid().parse(id)}.json`);
}

/** Written beside the launcher or waiter record of the same id, in the directory that record made. */
export async function writeRunExpected(
  stateRoot: string,
  id: string,
  expected: RunExpected,
): Promise<void> {
  await writeFileAtomic(
    expectedFile(stateRoot, id),
    `${JSON.stringify(RunExpectedSchema.parse({ schema: 'run-expected/v1', id, ...expected }), null, 2)}\n`,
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
  const { usualMs, short, whyLong, passed, deliveries } = parsed.data;
  return { usualMs, short, whyLong, passed, deliveries };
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

export async function removeRunExpected(stateRoot: string, id: string): Promise<void> {
  await rm(expectedFile(stateRoot, id), { force: true });
}
