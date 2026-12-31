import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import type { RunWaiter } from './admission-queue.ts';
import { firstForResource, type ResourceLine } from './resource-place.ts';
import type { RunExpected } from './run-expected.ts';
import type { WaitsOn } from './run-waits.ts';

/*
 * Which runs of the line sleep, and which of them have to be awake.
 *
 * Every waiting run asked for its place each five seconds, though only the first of the line could get one:
 * thirty of them held 1.8 GB and wrote the same answer. Now a run whose turn is not near gives its memory
 * back (`run-rest-program.ts`), and those that go on asking say here who is next. A sleeper reads this
 * file and nothing else. It wakes when it is named, and when nobody has written the file for a while.
 *
 * A file of its own: the line is read strictly by every DevKit of the node, and an older one, which never
 * sleeps, needs to know nothing of it.
 */

/** A run that asked this recently is there to wake the others. */
const ASKED_LATELY_MS = 12_000;

const WaitsOnSchema = z.object({
  resource: z.string().nullable(),
  holders: z
    .array(
      z.object({
        id: z.string().nullable(),
        label: z.string().nullable(),
        project: z.string().nullable(),
        deliveries: z.array(z.string()),
      }),
    )
    .nullable(),
});

const RestingRunSchema = z.object({
  waitId: z.uuid(),
  /** It may start in the place kept for short runs, when it is short. */
  takesShortPlace: z.boolean(),
});

const RunRestSchema = z.object({
  schema: z.literal('run-rest/v1'),
  /** The living runs of the line, the first one first. */
  order: z.array(z.uuid()),
  asleep: z.array(RestingRunSchema),
  /** The runs that ask, and when each did last. */
  asking: z.array(RestingRunSchema.extend({ at: UtcInstantSchema })),
  /** The runs that may be the next to start: none of them sleeps. */
  next: z.array(z.uuid()),
  /** The time these stand in the line is not of their own wait (`run-raises.ts`). */
  behindRaised: z.array(z.uuid()),
  /** What a sleeper waits for; `of` holds those that wait for something else than the others. */
  waitsOn: z.object({
    all: WaitsOnSchema,
    of: z.record(z.uuid(), WaitsOnSchema),
  }),
});
export type RunRest = z.infer<typeof RunRestSchema>;

export const runRestFile = (stateRoot: string): string =>
  path.join(stateRoot, 'run-places', 'rest.json');

/** `null` when nobody of the line can sleep; a broken file is the same, and the next ask writes it anew. */
export async function readRunRest(stateRoot: string): Promise<RunRest | null> {
  const raw = await readFile(runRestFile(stateRoot), 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  const parsed = raw === null ? null : RunRestSchema.safeParse(parseJsonOrNull(raw));
  return parsed?.success ? parsed.data : null;
}

/** Not made durable: after a crash of the machine nobody of this line is alive. */
const writeRunRest = (stateRoot: string, rest: Omit<RunRest, 'schema'>): Promise<void> =>
  writeFileAtomic(
    runRestFile(stateRoot),
    `${JSON.stringify(RunRestSchema.parse({ schema: 'run-rest/v1', ...rest }))}\n`,
    { mode: 0o640 },
  );

/**
 * The runs that may be the next to start: the first for an ordinary place, the first that may have the one
 * kept for short runs, and the first for each resource. When any run of the line can start, one of these can.
 */
function nextToStart(
  turns: ResourceLine<RunWaiter>,
  takesShortPlace: (waiter: RunWaiter) => boolean,
): RunWaiter[] {
  const known = ({ waitId }: RunWaiter): RunExpected | undefined =>
    turns.expected.get(waitId);
  const ordinary = turns.ready.filter((waiter) => known(waiter)?.resourcePlace !== true);
  const short = ordinary.find(
    (waiter) => known(waiter)?.short === true && takesShortPlace(waiter),
  );
  const light = turns.ready.filter(
    (waiter) =>
      known(waiter)?.resourcePlace === true &&
      firstForResource(turns, {
        needs: turns.needs.get(waiter.waitId) ?? [],
        waitId: waiter.waitId,
      }) === null,
  );
  return [
    ...new Set([
      ...ordinary.slice(0, 1),
      ...(short === undefined ? [] : [short]),
      ...light,
    ]),
  ];
}

/** Said at every ask, under the admission lock: who stands in the line, who sleeps, and whose turn is near. */
export async function keepRunRest(
  stateRoot: string,
  asked: {
    readonly waitId: string | undefined;
    readonly takesShortPlace: boolean;
    readonly line: readonly RunWaiter[];
    readonly now: Date;
    /** The runs whose turn it could be; the memory of the machine is measured for it only when somebody sleeps. */
    readonly turns: (isSomebodyAsleep: boolean) => Promise<ResourceLine<RunWaiter>>;
    readonly isBehindRaised: (waitId: string) => boolean;
    readonly waitsOn: (asleep: readonly string[]) => Promise<RunRest['waitsOn']>;
  },
): Promise<void> {
  const { waitId, takesShortPlace, line, now } = asked;
  const before = await readRunRest(stateRoot);
  const inLine = new Set(line.map((waiter) => waiter.waitId));
  if (before === null && (line.length < 2 || waitId === undefined)) return;
  const asleep = (before?.asleep ?? []).filter(
    (one) => one.waitId !== waitId && inLine.has(one.waitId),
  );
  const asking = [
    ...(before?.asking ?? []).filter(
      (one) => one.waitId !== waitId && inLine.has(one.waitId) && isRecent(one.at, now),
    ),
    ...(waitId !== undefined && inLine.has(waitId)
      ? [{ waitId, takesShortPlace, at: now.toISOString() }]
      : []),
  ];
  /* A run of an earlier DevKit is not among them: it is awake, and nobody knows which place it may take. */
  const forShortPlace = new Set(
    [...asleep, ...asking].filter((one) => one.takesShortPlace).map((one) => one.waitId),
  );
  await writeRunRest(stateRoot, {
    order: line.map((waiter) => waiter.waitId),
    asleep,
    asking,
    next: nextToStart(await asked.turns(asleep.length > 0), (waiter) =>
      forShortPlace.has(waiter.waitId),
    ).map((waiter) => waiter.waitId),
    behindRaised: asleep
      .map((one) => one.waitId)
      .filter((asleepId) => asked.isBehindRaised(asleepId)),
    waitsOn: await asked.waitsOn(asleep.map((one) => one.waitId)),
  });
}

const isRecent = (at: string, now: Date): boolean =>
  Math.abs(now.getTime() - Date.parse(at)) < ASKED_LATELY_MS;

/**
 * Whether the run may sleep: its turn is not near, and another one is awake to say when it is. Called under
 * the admission lock, so that two runs do not leave the watch to each other.
 */
export async function layToRest(
  stateRoot: string,
  run: { waitId: string; now: Date },
): Promise<boolean> {
  const { waitId, now } = run;
  const rest = await readRunRest(stateRoot);
  const own = rest?.asking.find((one) => one.waitId === waitId);
  if (rest === null || own === undefined || rest.next.includes(waitId)) return false;
  const asking = rest.asking.filter((one) => one.waitId !== waitId);
  if (!asking.some((one) => isRecent(one.at, now))) return false;
  await writeRunRest(stateRoot, {
    ...rest,
    asking,
    asleep: [
      ...rest.asleep.filter((one) => one.waitId !== waitId),
      { waitId, takesShortPlace: own.takesShortPlace },
    ],
  });
  return true;
}

/**
 * A run leaves the line. One that was next, or the last awake, names the first sleeper in its stead, which
 * then does not have to notice the silence. Called under the admission lock.
 */
export async function leaveRunRest(
  stateRoot: string,
  waitId: string,
  now: Date,
): Promise<void> {
  const rest = await readRunRest(stateRoot);
  if (rest === null) return;
  const isOther = (one: { waitId: string }) => one.waitId !== waitId;
  const order = rest.order.filter((one) => one !== waitId);
  const asleep = rest.asleep.filter(isOther);
  const asking = rest.asking.filter(isOther);
  const isNeeded =
    rest.next.includes(waitId) || !asking.some((one) => isRecent(one.at, now));
  const first = isNeeded
    ? order.find((one) => asleep.some((sleeper) => sleeper.waitId === one))
    : undefined;
  const next = rest.next.filter((one) => one !== waitId);
  await writeRunRest(stateRoot, {
    ...rest,
    order,
    asleep,
    asking,
    next: first === undefined || next.includes(first) ? next : [...next, first],
  });
}

/** What the runs that sleep wait for, when all of them wait for the same but those of `of`. */
export const restingWaitsOn = (
  all: WaitsOn,
  of: Readonly<Record<string, WaitsOn>>,
): RunRest['waitsOn'] => RunRestSchema.shape.waitsOn.parse({ all, of });
