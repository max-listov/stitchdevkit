import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import type { KeptDelivery } from './delivery-contract.ts';
import { deliveriesGoingFirst } from './delivery-history.ts';
import { DELIVERY_WAIT_LIMIT_MINUTES } from './delivery-turn-limit.ts';
import type { RunExpected } from './run-expected.ts';
import { readAllRunNeeds } from './run-needs.ts';
import { RAISED_PROJECT_PRIORITY } from './run-raises.ts';

/*
 * The runs of a delivery that was opened with the right to go first stand before everybody nobody raised by
 * word. Two foreign runs of seven minutes each before the build a person waits for cost a delivery a quarter
 * of an hour. The others are not put off for good: one that waited longer than the limit
 * (the setting `delivery-wait-limit`) takes the next place it can use before the delivery, and then it is the
 * turn of the delivery again.
 */

/** What a run without `--needs` waits for. Not a name a resource can have. */
const PLACE = '*place';

/** The priority every DevKit on the node puts first, whatever it knows of deliveries. */
const FIRST_PRIORITY = 300;

const DeliveryTurnSchema = z.object({
  schema: z.literal('run-delivery-turn/v1'),
  /** What a run over the limit took before the delivery: of these the delivery is next. */
  owed: z.array(z.object({ what: z.string().min(1), admissionId: z.uuid() })),
  /** The waiting runs a run of a delivery took a place before. */
  passed: z.array(z.object({ waitId: z.uuid(), deliveryId: z.uuid() })),
  /**
   * The run that is next while a delivery goes first, and the priority it has. The line itself says the
   * highest one for it, because the DevKits of other projects on the node order it by that alone, and a place
   * two versions give to two different runs would stand free.
   */
  next: z.object({ waitId: z.uuid(), priority: z.int().min(0) }).nullable(),
});
export type DeliveryTurn = z.infer<typeof DeliveryTurnSchema>;

const NOBODY: DeliveryTurn = {
  schema: 'run-delivery-turn/v1',
  owed: [],
  passed: [],
  next: null,
};

const turnFile = (stateRoot: string): string =>
  path.join(stateRoot, 'run-delivery-turn.json');

/** A record that does not parse is read as none: whose turn it is may not stop every run of the node. */
export async function readDeliveryTurn(stateRoot: string): Promise<DeliveryTurn> {
  const raw = await orNullWhenAbsent(() => readFile(turnFile(stateRoot), 'utf8'));
  const read = raw === null ? null : DeliveryTurnSchema.safeParse(parseJsonOrNull(raw));
  return read?.success ? read.data : NOBODY;
}

/** Written under the admission lock, in the directory the line already stands in. */
export async function writeDeliveryTurn(
  stateRoot: string,
  turn: DeliveryTurn,
): Promise<void> {
  await writeFileAtomic(turnFile(stateRoot), `${JSON.stringify(turn, null, 2)}\n`, {
    mode: 0o640,
    durability: 'directory',
  });
}

interface Standing {
  readonly waitId: string;
  readonly priority: number;
  readonly waitingSince: string;
}

/** The line as it is written: the run that is next has the priority everybody reads as the first. */
export const withNextFirst = <Waiter extends Standing>(
  line: readonly Waiter[],
  { next }: DeliveryTurn,
): Waiter[] =>
  line.map((waiter) =>
    waiter.waitId === next?.waitId ? { ...waiter, priority: FIRST_PRIORITY } : waiter,
  );

/** The line as it stands, from the one that is written. */
export const withOwnPriority = <Waiter extends Standing>(
  line: readonly Waiter[],
  { next }: DeliveryTurn,
): Waiter[] =>
  line.map((waiter) =>
    waiter.waitId === next?.waitId ? { ...waiter, priority: next.priority } : waiter,
  );

/** What has to be known of a line to put the runs of deliveries first in it. */
export interface DeliveryStanding {
  /** The delivery each run goes first for, by its id in the line. */
  readonly rights: ReadonlyMap<string, KeptDelivery>;
  readonly needs: ReadonlyMap<string, readonly string[]>;
  readonly owed: ReadonlySet<string>;
  readonly limitMs: number;
  readonly now: Date;
}

/** `null` when no run of the line goes first for a delivery. */
export async function readDeliveryStanding(
  stateRoot: string,
  input: {
    line: readonly Standing[];
    expected: ReadonlyMap<string, RunExpected>;
    turn: DeliveryTurn;
    now: Date;
    limitMs?: number;
  },
): Promise<DeliveryStanding | null> {
  const { line, expected } = input;
  const named = line.filter(
    ({ waitId }) => (expected.get(waitId)?.deliveries.length ?? 0) > 0,
  );
  if (named.length === 0) return null;
  const first = await deliveriesGoingFirst(path.join(stateRoot, 'run-progress'));
  const rights = new Map(
    named.flatMap(({ waitId }) => {
      const delivery = expected
        .get(waitId)
        ?.deliveries.flatMap((id) => first.get(id) ?? [])
        .at(0);
      return delivery === undefined ? [] : [[waitId, delivery] as const];
    }),
  );
  if (rights.size === 0) return null;
  return {
    rights,
    needs: await readAllRunNeeds(
      stateRoot,
      line.map(({ waitId }) => waitId),
    ),
    owed: new Set(input.turn.owed.map(({ what }) => what)),
    limitMs: input.limitMs ?? DELIVERY_WAIT_LIMIT_MINUTES * 60_000,
    now: input.now,
  };
}

/** A person's word stands above every delivery: a raised project, a run raised by name. */
const isRaised = ({ priority }: Standing): boolean => priority >= RAISED_PROJECT_PRIORITY;

const waitsFor = ({ needs }: DeliveryStanding, waitId: string): readonly string[] =>
  needs.get(waitId) ?? [PLACE];

const isOverLimit = (standing: DeliveryStanding, waiter: Standing): boolean =>
  !standing.rights.has(waiter.waitId) &&
  standing.now.getTime() - Date.parse(waiter.waitingSince) >= standing.limitMs;

/**
 * The line with the runs of deliveries first: after those a person raised, each before everybody else but one
 * run over the limit at a time. Whose turn it is counts for the common place and for each resource apart, so a
 * run that waits for a compiler does not lose its turn to one that took a place.
 */
export function deliveriesFirst<Waiter extends Standing>(
  line: readonly Waiter[],
  standing: DeliveryStanding | null,
): Waiter[] {
  if (standing === null || !line.some(({ waitId }) => standing.rights.has(waitId)))
    return [...line];
  const others = line.filter((waiter) => !isRaised(waiter));
  const own = others.filter(({ waitId }) => standing.rights.has(waitId));
  const over = others
    .filter((waiter) => isOverLimit(standing, waiter))
    .sort((left, right) => left.waitingSince.localeCompare(right.waitingSince));
  const owed = new Set(standing.owed);
  const first: Waiter[] = [];
  while (own.length > 0) {
    const at = over.findIndex(
      ({ waitId }) => !waitsFor(standing, waitId).some((what) => owed.has(what)),
    );
    const [next] = at === -1 ? own.splice(0, 1) : over.splice(at, 1);
    if (next === undefined) break;
    first.push(next);
    for (const what of waitsFor(standing, next.waitId))
      if (at === -1) owed.delete(what);
      else owed.add(what);
    if (at === -1) owed.delete(PLACE);
  }
  const placed = new Set(first);
  return [
    ...line.filter(isRaised),
    ...first,
    ...others.filter((waiter) => !placed.has(waiter)),
  ];
}

/** Whose turn it is once the first of `ready`, the runs that can take a place now, is known. */
export function turnWithNext(
  turn: DeliveryTurn,
  line: readonly Standing[],
  [next]: readonly Standing[],
  standing: DeliveryStanding | null,
): DeliveryTurn {
  const waiting = new Set(line.map(({ waitId }) => waitId));
  return {
    ...turn,
    passed: turn.passed.filter(({ waitId }) => waiting.has(waitId)),
    next:
      standing === null || next === undefined
        ? null
        : { waitId: next.waitId, priority: next.priority },
  };
}

/** Whose turn it is after a run of the line got its place. */
export function turnAfter(
  turn: DeliveryTurn,
  taken: {
    waitId: string | undefined;
    admissionId: string;
    /** The runs that could have taken it, in their order. */
    ready: readonly Standing[];
    standing: DeliveryStanding | null;
  },
): DeliveryTurn {
  const { ready, standing, admissionId } = taken;
  const taker = ready.find(({ waitId }) => waitId === taken.waitId);
  if (standing === null || taker === undefined || isRaised(taker)) return turn;
  const what = waitsFor(standing, taker.waitId);
  const delivery = standing.rights.get(taker.waitId);
  if (delivery === undefined)
    return isOverLimit(standing, taker) &&
      ready.some(({ waitId }) => standing.rights.has(waitId))
      ? {
          ...turn,
          owed: [...turn.owed, ...what.map((one) => ({ what: one, admissionId }))],
        }
      : turn;
  const passed = ready.filter(
    (waiter) =>
      !isRaised(waiter) &&
      !standing.rights.has(waiter.waitId) &&
      waiter.waitingSince < taker.waitingSince,
  );
  const again = new Set(passed.map(({ waitId }) => waitId));
  return {
    ...turn,
    owed: turn.owed.filter((one) => one.what !== PLACE && !what.includes(one.what)),
    passed: [
      ...turn.passed.filter(({ waitId }) => !again.has(waitId)),
      ...passed.map(({ waitId }) => ({ waitId, deliveryId: delivery.id })),
    ],
  };
}

/** A run that gave its place back before it began took nobody's turn. */
export async function returnTurn(stateRoot: string, admissionId: string): Promise<void> {
  const turn = await readDeliveryTurn(stateRoot);
  const owed = turn.owed.filter((one) => one.admissionId !== admissionId);
  if (owed.length !== turn.owed.length)
    await writeDeliveryTurn(stateRoot, { ...turn, owed });
}

export const describeDeliveryName = ({
  product,
  machine,
}: Pick<KeptDelivery, 'product' | 'machine'>): string =>
  `the delivery of ${product} to ${machine}`;

/**
 * The short run the place kept for short runs goes to before the one that asks, or `null` when it may ask.
 * That place has no order of its own: whoever asks first has it. Only a run of a delivery changes that.
 */
export function shortTurn(
  ready: readonly (Standing & { label: string })[],
  known: {
    expected: ReadonlyMap<string, RunExpected>;
    standing: DeliveryStanding | null;
    waitId: string | undefined;
  },
): string | null {
  const { expected, standing, waitId } = known;
  const short = ready.filter((waiter) => expected.get(waiter.waitId)?.short === true);
  const [first] = short;
  if (
    standing === null ||
    first === undefined ||
    first.waitId === waitId ||
    !short.some((waiter) => standing.rights.has(waiter.waitId))
  )
    return null;
  const delivery = standing.rights.get(first.waitId);
  return `the short place goes to ${JSON.stringify(first.label)} first${delivery === undefined ? '' : `, for ${describeDeliveryName(delivery)}`}`;
}

export const NodeQueueDeliverySchema = z.strictObject({
  id: z.uuid(),
  project: z.string().min(1),
  product: z.string().min(1),
  machine: z.string().min(1),
});
type NodeQueueDelivery = z.infer<typeof NodeQueueDeliverySchema>;

const shownDelivery = ({
  id,
  project,
  product,
  machine,
}: KeptDelivery): NodeQueueDelivery => ({ id, project, product, machine });

interface DeliveryTurnShown {
  goesFirstFor?: NodeQueueDelivery;
  behindDelivery?: NodeQueueDelivery & { until: string };
}

/** What a reader of the line is told: for which delivery a run goes first, and which one passed a run. */
export async function describeDeliveryTurns(
  stateRoot: string,
  input: {
    /** In the order they get a place. */
    line: readonly Standing[];
    standing: DeliveryStanding | null;
    /** The resource each run waits for that somebody holds now. */
    waitsForResource: (waitId: string) => string | null;
    limitMs: number;
  },
): Promise<ReadonlyMap<string, DeliveryTurnShown>> {
  const { line, standing, limitMs } = input;
  const { passed } = await readDeliveryTurn(stateRoot);
  const open =
    passed.length === 0
      ? new Map<string, KeptDelivery>()
      : await deliveriesGoingFirst(path.join(stateRoot, 'run-progress'));
  return new Map(
    line.flatMap((waiter, index): [string, DeliveryTurnShown][] => {
      const own = standing?.rights.get(waiter.waitId);
      if (own !== undefined)
        return [[waiter.waitId, { goesFirstFor: shownDelivery(own) }]];
      if (isRaised(waiter)) return [];
      const resource = input.waitsForResource(waiter.waitId);
      const before = line
        .slice(0, index)
        .find(
          ({ waitId, waitingSince }) =>
            standing?.rights.has(waitId) === true &&
            waitingSince > waiter.waitingSince &&
            (resource === null ||
              standing.needs.get(waitId)?.includes(resource) === true),
        );
      const delivery =
        (before && standing?.rights.get(before.waitId)) ??
        open.get(passed.find(({ waitId }) => waitId === waiter.waitId)?.deliveryId ?? '');
      if (delivery === undefined) return [];
      const until = new Date(Date.parse(waiter.waitingSince) + limitMs).toISOString();
      return [[waiter.waitId, { behindDelivery: { ...shownDelivery(delivery), until } }]];
    }),
  );
}
