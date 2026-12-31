import { readdir, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { ProcessInstanceSchema } from 'stitchkit/process';
import { z } from 'zod';
import { orNullWhenAbsent, readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { appendRunChange, changedRun, changesOfRun } from '../../../src/run-changes.ts';
import {
  RunProgressKindSchema,
  RunProgressVisibilitySchema,
} from '../../../src/run-progress-contract.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { admissionProcessIsHeld } from './admission-process.ts';
import { probeRunHolderLease, probeRunWaiterLease } from './queue-lease.ts';

/**
 * The number a run has from the moment it stands in the line: its place and its line in the history carry
 * the same one, so whoever saw it wait can tell when it ends.
 *
 * A file of its own (`number-<waitId>.json` under `run-places/`), as every record there is: a waiter without
 * one was put in the line by an earlier DevKit, or is of a kind the history does not keep. The file stays
 * under the number itself (`placed-<id>.json`) while the run has its place, one that never waited included,
 * because a run may lose it before it began, and then nothing else would tell that it is over.
 */
const RunNumberSchema = z.object({
  schema: z.literal('run-number/v1'),
  id: z.uuid(),
  /** Its entry in the line; `null` for a run that got its place at once. */
  waitId: z.uuid().nullable(),
  pid: z.int().positive(),
  process: ProcessInstanceSchema,
  queuedAt: UtcInstantSchema,
  label: z.string().min(1),
  project: z.string().min(1).nullable(),
  kind: RunProgressKindSchema.nullable(),
  task: z.string().min(1).nullable(),
  cwd: z.string().min(1).nullable(),
  /** Who may read what is told of it. */
  visibility: RunProgressVisibilitySchema,
});
export type RunNumber = Omit<z.infer<typeof RunNumberSchema>, 'schema'>;

const NUMBER_FILE = /^(?:number|placed)-[0-9a-f-]{36}\.json$/;

const numbersIn = (stateRoot: string): string => path.join(stateRoot, 'run-places');

const waitingFile = (stateRoot: string, waitId: string): string =>
  path.join(numbersIn(stateRoot), `number-${z.uuid().parse(waitId)}.json`);

const placedFile = (stateRoot: string, id: string): string =>
  path.join(numbersIn(stateRoot), `placed-${z.uuid().parse(id)}.json`);

/** Where the changes of the runs of this line are told. */
const journalOf = (stateRoot: string): string => path.join(stateRoot, 'run-progress');

async function readNumber(file: string): Promise<RunNumber | null> {
  const raw = await readTextOrNull(file);
  const read = RunNumberSchema.safeParse(raw === null ? null : parseJsonOrNull(raw));
  return read.success ? read.data : null;
}

async function writeNumber(file: string, number: RunNumber): Promise<void> {
  await writeFileAtomic(
    file,
    `${JSON.stringify(RunNumberSchema.parse({ schema: 'run-number/v1', ...number }), null, 2)}\n`,
    { mode: 0o640, durability: 'none' },
  );
}

/** An observer that cannot be told never costs a run its place. */
async function observing(what: () => Promise<void>): Promise<void> {
  try {
    await what();
  } catch (error) {
    console.warn(
      `The change of a run could not be told: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const told = <Type extends 'queued' | 'left'>(
  number: RunNumber,
  type: Type,
  at?: Date,
) => ({
  ...changedRun({ ...number, parentId: null }, at),
  type,
});

/** The number of a run in the line, or `null` for one that has none. */
export async function readRunNumber(
  stateRoot: string,
  waitId: string,
): Promise<string | null> {
  return (await readNumber(waitingFile(stateRoot, waitId)))?.id ?? null;
}

/** Called under the admission lock, in the directory the waiter record made. */
export async function giveRunNumber(
  stateRoot: string,
  number: RunNumber & { waitId: string },
): Promise<void> {
  await observing(async () => {
    await writeNumber(waitingFile(stateRoot, number.waitId), number);
    await appendRunChange(
      journalOf(stateRoot),
      told(number, 'queued', new Date(number.queuedAt)),
      number.visibility,
    );
  });
}

/** A run got its place without waiting. It is told of as it begins, or as it ends without having begun. */
export async function placeRunNumber(
  stateRoot: string,
  number: RunNumber & { waitId: null },
): Promise<void> {
  await observing(() => writeNumber(placedFile(stateRoot, number.id), number));
}

/** Tell that the run is over, unless it began: then its own record tells how it ended. */
async function tellLeft(
  stateRoot: string,
  file: string,
  number: RunNumber,
): Promise<void> {
  const mine = await orNullWhenAbsent(async () => {
    await unlink(file);
    return true;
  });
  if (!mine) return;
  const journal = journalOf(stateRoot);
  const types = await changesOfRun(journal, number.id, new Date(number.queuedAt));
  if (types.some((type) => type !== 'queued')) return;
  await appendRunChange(journal, told(number, 'left'), number.visibility);
}

/** The run goes out of the line: to the place it was given, or without one. */
export async function leaveWithRunNumber(
  stateRoot: string,
  waitId: string,
  hasPlace: (id: string) => boolean,
): Promise<void> {
  await observing(async () => {
    const file = waitingFile(stateRoot, waitId);
    const number = await readNumber(file);
    if (number === null) return;
    if (!hasPlace(number.id)) return tellLeft(stateRoot, file, number);
    await writeNumber(placedFile(stateRoot, number.id), number);
    await rm(file, { force: true });
  });
}

/** The place went back. A run that never began in it is over with that. */
export async function returnRunNumber(stateRoot: string, id: string): Promise<void> {
  await observing(async () => {
    const file = placedFile(stateRoot, id);
    const number = await readNumber(file);
    if (number !== null) await tellLeft(stateRoot, file, number);
  });
}

async function isGone(
  stateRoot: string,
  number: RunNumber,
  isPlaced: boolean,
): Promise<boolean> {
  const lease =
    isPlaced || number.waitId === null
      ? await probeRunHolderLease(stateRoot, number.id)
      : await probeRunWaiterLease(stateRoot, number.waitId);
  if (lease !== 'absent') return lease === 'released';
  return !(await admissionProcessIsHeld(number, {}));
}

/** Tell of the runs that were killed before they began, and answer how many still wait or have a place. */
export async function settleRunNumbers(stateRoot: string): Promise<number> {
  const names = (await orNullWhenAbsent(() => readdir(numbersIn(stateRoot)))) ?? [];
  let living = 0;
  for (const name of names.filter((one) => NUMBER_FILE.test(one))) {
    const file = path.join(numbersIn(stateRoot), name);
    const number = await readNumber(file);
    if (number === null) continue;
    if (await isGone(stateRoot, number, name.startsWith('placed-')))
      await tellLeft(stateRoot, file, number);
    else living += 1;
  }
  return living;
}
