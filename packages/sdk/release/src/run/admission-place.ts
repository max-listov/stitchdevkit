import type { RunAdmissionOutcome } from './admission.ts';
import {
  keepDeliveryTurn,
  type RunWaiter,
  type settleRunLine,
} from './admission-queue.ts';
import { readyRuns, refusalInTurn } from './admission-refusal.ts';
import type { RunAdmissionRegistry } from './admission-registry.ts';
import { type DeliveryTurn, shortTurn, turnWithNext } from './delivery-turn.ts';
import {
  type MemoryNeed,
  memoryShortage,
  passedUntil,
  turnsByMemory,
} from './memory-turn.ts';
import { promisedMemory } from './promised-memory.ts';
import {
  blindToFreePlace,
  firstForResource,
  type ResourceLine,
  readResourcePlaces,
  rivalsFor,
} from './resource-place.ts';
import { type RunExpectation, writeRunExpected } from './run-expected.ts';
import {
  describeBusyResource,
  type ExternalResourceLockProbe,
  findBusyResource,
  findBusyWaiterIds,
  probeBusyExternalResources,
  readAllRunNeeds,
} from './run-needs.ts';
import { type OutOfTurnRequest, RUNS_ABOVE_LIMIT } from './run-out-of-turn.ts';
import { RAISED_PROJECT_PRIORITY, standsBehindRaised } from './run-raises.ts';
import { keepRunRest, restingWaitsOn } from './run-rest.ts';
import { type WaitsOn, waitsOnHolders, waitsOnNext } from './run-waits.ts';
import {
  askShortPlace,
  readShortPlace,
  type ShortPlaces,
  type ShortRunRequest,
  shortPlacesOf,
} from './short-place.ts';

type Living = RunAdmissionRegistry['admissions'];
type SettledLine = Awaited<ReturnType<typeof settleRunLine>>;
type PlaceRefusal = Omit<Extract<RunAdmissionOutcome, { status: 'refused' }>, 'status'>;

/** The refusal of a run while the machine has more to do than it can. */
export const MACHINE_BUSY = 'run-admission-machine-busy';
/** The refusal of a run while the last one that started is not in the load of the machine yet. */
export const START_GAP = 'run-admission-start-gap';

/** What an ask for a place wants to know of the machine (`node/machine-overload.ts`). */
export interface MachineAsk {
  /**
   * Why the machine has too much to do for one more run, or `null`; asked under the lock, and only when
   * others work beside it. A run out of turn does not ask.
   */
  readonly machineBusy?: () => Promise<string | null>;
  /** Why nobody starts on the machine now, the only run and one out of turn included, or `null`. */
  readonly machineFull?: () => Promise<string | null>;
  /**
   * How long after the last start the next run beside others comes, so that the load it is judged by has the last
   * one in it. A short run and one out of turn are not held, and a short place is no start.
   */
  readonly startGapMs?: number;
}

/** What a run asks for a place with. */
interface PlaceRequest extends MachineAsk {
  readonly stateRoot: string;
  readonly concurrentRuns: number;
  readonly waitId?: string;
  readonly outOfTurn?: OutOfTurnRequest;
  readonly short?: ShortRunRequest;
  readonly expected?: RunExpectation;
  readonly needs?: readonly string[];
  readonly resourceLocks?: Readonly<Record<string, string>>;
  readonly probeResourceLock?: ExternalResourceLockProbe;
  readonly needsFree?: MemoryNeed;
}

/** What the node looks like now, read under the admission lock. */
interface PlaceNode {
  readonly living: Living;
  readonly scopes: readonly string[];
  readonly settled: SettledLine;
  /** The words of runs that work out of turn now. */
  readonly busyWords: ReadonlySet<string>;
  readonly now: Date;
}

/** The place a run got: an ordinary one, the one kept for short runs, or that of its resource. */
interface GivenPlace {
  readonly kind: 'ordinary' | 'short' | 'resource';
  readonly shortPlaces: ShortPlaces;
  /** How many of the ordinary places are held. */
  readonly taken: number;
  readonly turn: DeliveryTurn;
  /** The runs that could have taken it, in their order. */
  readonly ready: readonly RunWaiter[];
}

/** Which of the declared shared resources somebody holds: those of the caller, and those of the line. */
async function busyResources(
  input: PlaceRequest,
  { living, settled: { line } }: PlaceNode,
): Promise<{
  refusal: PlaceRefusal | null;
  busyWaiters: ReadonlySet<string>;
  waiterNeeds: ReadonlyMap<string, readonly string[]>;
  /** What a run waits for that needs these and may not have them yet; `null` when they are free. */
  waitsOnBusy: (needs: readonly string[]) => Promise<WaitsOn | null>;
}> {
  const { stateRoot, needs = [] } = input;
  const [holderNeeds, waiterNeeds] = await Promise.all([
    readAllRunNeeds(
      stateRoot,
      living.map((entry) => entry.admissionId),
    ),
    readAllRunNeeds(
      stateRoot,
      line.map((waiter) => waiter.waitId),
    ),
  ]);
  const externallyBusy = await probeBusyExternalResources({
    resources: new Set([...needs, ...[...waiterNeeds.values()].flat()]),
    ...(input.resourceLocks === undefined ? {} : { resourceLocks: input.resourceLocks }),
    ...(input.probeResourceLock === undefined ? {} : { probe: input.probeResourceLock }),
  });
  const holders = living.map((entry) => ({
    id: entry.admissionId,
    label: entry.label,
    pid: entry.pid,
  }));
  const held = { holders, holderNeeds, externallyBusy };
  const waitsOnBusy = async (needed: readonly string[]): Promise<WaitsOn | null> => {
    const busy = findBusyResource({ needs: needed, ...held });
    if (busy === null) return null;
    const { resource, holder } = busy;
    return await waitsOnHolders(
      stateRoot,
      living.filter(
        ({ admissionId }) => holder.kind === 'run' && holder.id === admissionId,
      ),
      { resource, unregistered: holder.kind === 'external' },
    );
  };
  const busy = findBusyResource({ needs, ...held });
  const waitsOn = busy && (await waitsOnBusy(needs));
  return {
    refusal:
      busy === null || waitsOn === null
        ? null
        : {
            reason: 'run-admission-resource-busy',
            detail: describeBusyResource(busy),
            waitsOn,
          },
    busyWaiters: findBusyWaiterIds({ line, waiterNeeds, ...held }),
    waiterNeeds,
    waitsOnBusy,
  };
}

/**
 * The refusal of a run whose turn it is not, with what it waits for: the one before it in the line, or those
 * that hold the places. `null` when it is short and may take the place kept for such runs.
 */
async function refusalUnlessShort(
  input: PlaceRequest,
  refused: NonNullable<ReturnType<typeof refusalInTurn>>,
  node: PlaceNode & {
    shortPlaces: ShortPlaces;
    /** The runs that hold ordinary places. */
    ordinary: Living;
    taken: number;
    ready: readonly RunWaiter[];
  },
): Promise<PlaceRefusal | null> {
  const { stateRoot, waitId } = input;
  const { ordinary, settled } = node;
  const { expected, standing } = settled;
  const waitsFor = input.short
    ? (shortTurn(node.ready, { expected, standing, waitId }) ??
      askShortPlace(input.short, node.shortPlaces))
    : '';
  if (waitsFor === null) return null;
  const { reason, detail, next } = refused;
  return {
    reason,
    detail: waitsFor === '' ? detail : `${detail} It is short, and ${waitsFor}.`,
    /* A run above the limit holds the next place to be freed, so others wait longer for it too. */
    behindRaised:
      standsBehindRaised(settled.raises, waitId) ||
      (input.outOfTurn === undefined && node.busyWords.size > 0),
    waitsOn:
      next === undefined
        ? await waitsOnHolders(stateRoot, ordinary, {
            unregistered: node.taken > ordinary.length,
          })
        : waitsOnNext(next, expected.get(next.waitId)?.deliveries ?? []),
  };
}

/** The refusal of a light run whose resource is free and goes to another run first. */
function refusalInResourceTurn(
  line: ResourceLine<RunWaiter>,
  asking: { needs: readonly string[]; waitId: string | undefined },
): PlaceRefusal | null {
  const next = firstForResource(line, asking);
  if (next === null) return null;
  const theirs = line.needs.get(next.waitId) ?? [];
  const resource = asking.needs.find((name) => theirs.includes(name)) ?? null;
  return {
    reason: 'run-admission-queued',
    detail: `resource "${resource}" goes first to PID ${next.pid}: ${JSON.stringify(next.label)}, waiting since ${next.waitingSince}.`,
    waitsOn: {
      ...waitsOnNext(next, line.expected.get(next.waitId)?.deliveries ?? []),
      resource,
    },
  };
}

/** The refusal of a run while another one is waited for until its memory is free. */
const refusalBehindMemory = (
  { line, raises, expected }: SettledLine,
  waitedFor: RunWaiter,
  waitId: string | undefined,
): PlaceRefusal => {
  const since = expected.get(waitedFor.waitId)?.shortOfMemory?.since;
  const position = line.findIndex((waiter) => waiter.waitId === waitId);
  return {
    reason: 'run-admission-queued',
    detail: `PID ${waitedFor.pid}: ${JSON.stringify(waitedFor.label)} waits for its memory since ${since}, and it is its turn: no other run starts before it${position < 0 ? '' : `; this run is number ${position + 1} of ${line.length}`}.`,
    behindRaised: standsBehindRaised(raises, waitId),
    waitsOn: waitsOnNext(waitedFor, expected.get(waitedFor.waitId)?.deliveries ?? []),
  };
};

/** The free memory as the run that asks may count on it, and how much of what is free others were promised. */
interface FreeMemory {
  readonly available: number | null;
  readonly promised: number;
}

/**
 * What is free for one more run. What the others hold is read before what is free, so memory taken in between is
 * counted twice and never missed.
 */
async function freeMemory(
  { stateRoot, needsFree }: PlaceRequest,
  living: Living,
): Promise<FreeMemory> {
  const promised =
    needsFree?.measureHeld === undefined
      ? 0
      : await promisedMemory(stateRoot, living, needsFree.measureHeld);
  const free = (await needsFree?.available()) ?? null;
  return {
    available: free === null ? null : Math.max(0, free - promised),
    promised,
  };
}

/** Why the memory the run needs holds it back, kept beside its entry, so that the others know whom they pass. */
async function shortOfMemory(
  { stateRoot, waitId, needsFree }: PlaceRequest,
  { settled: { line, expected, standing }, now }: PlaceNode,
  waitedFor: RunWaiter | null,
  measure: () => Promise<FreeMemory>,
): Promise<string | null> {
  if (needsFree === undefined) return null;
  const { available, promised } = await measure();
  const why = memoryShortage(needsFree, available, promised);
  const own = line.find((waiter) => waiter.waitId === waitId);
  const known = own && expected.get(own.waitId);
  if (why === null || own === undefined || known === undefined) return why;
  const { bytes } = needsFree;
  const since = known.shortOfMemory?.since ?? now.toISOString();
  if (known.shortOfMemory?.bytes !== bytes)
    await writeRunExpected(stateRoot, own.waitId, {
      ...known,
      shortOfMemory: { since, bytes },
    });
  const until = passedUntil(own, since, standing);
  return `${why}. ${
    waitedFor === own || until <= now
      ? 'No other run starts before it now'
      : `Runs that fit go before it until ${until.toISOString()}, and then nobody does`
  }`;
}

/**
 * The refusal of a run while the last one that started is not in the load of the machine yet, or `null`. Asked
 * last, of a run that would start now: everything else that holds it back is said first. A run in a place kept
 * for short ones is no start, and a short run does not wait for one, unless it is a heavy one.
 */
export async function startGapRefusal(
  { stateRoot, startGapMs = 0, short, outOfTurn }: PlaceRequest,
  { living, shortPlaces, now }: { living: Living; shortPlaces: ShortPlaces; now: Date },
): Promise<PlaceRefusal | null> {
  if (outOfTurn !== undefined || (short !== undefined && !short.whyOrdinary)) return null;
  for (const last of living) {
    const age = now.getTime() - Date.parse(last.admittedAt);
    /* A start in the future is a clock that was set back, and holds nobody. */
    if (age < 0 || age >= startGapMs || shortPlaces.within.includes(last)) continue;
    return {
      reason: START_GAP,
      detail: `PID ${last.pid}: ${JSON.stringify(last.label)} has just started, and the load of the machine does not show it yet. The next run starts beside it in ${Math.ceil((startGapMs - age) / 1_000)} s, when there is room.`,
      waitsOn: await waitsOnHolders(stateRoot, [last]),
    };
  }
  return null;
}

/**
 * The refusal of a run while the machine has more to do than it can, or `null`.
 *
 * Only beside other runs of the queue: work outside it would stop the queue for good, and with one run at a
 * time the queue goes on whatever the machine does. Which one that is then goes by the wait, because the
 * ordinary places and those of the resources have an order each. A machine that is about to stop starts nobody
 * (`machineFull`), alone or by a word: the run would be the newest one, which is stopped then.
 */
async function refusalOnBusyMachine(
  input: PlaceRequest,
  node: PlaceNode,
  /** The first of each order. */
  firsts: readonly (RunWaiter | undefined)[],
  /** The run nobody else starts before (`memory-turn.ts`). */
  waitedFor: RunWaiter | null,
  measure: () => Promise<FreeMemory>,
): Promise<PlaceRefusal | null> {
  const {
    living,
    settled: { standing },
  } = node;
  const full = (await input.machineFull?.()) ?? null;
  if (full !== null)
    return {
      reason: MACHINE_BUSY,
      detail: `${full}. It starts when that is over.`,
      waitsOn:
        living.length > 0
          ? await waitsOnHolders(input.stateRoot, living)
          : { resource: null, holders: null },
    };
  if (input.outOfTurn !== undefined) return null;
  const own = firsts.find((waiter) => waiter?.waitId === input.waitId);
  const passes =
    own !== undefined &&
    (own.priority >= RAISED_PROJECT_PRIORITY || standing?.rights.has(own.waitId));
  const longer = passes
    ? undefined
    : firsts.find(
        (waiter) =>
          waiter !== undefined &&
          waiter !== own &&
          (own === undefined || waiter.waitingSince < own.waitingSince),
      );
  if (living.length === 0 && longer === undefined) return null;
  const why =
    (await input.machineBusy?.()) ??
    (await shortOfMemory(input, node, waitedFor, measure));
  return why === null
    ? null
    : {
        reason: MACHINE_BUSY,
        detail: `${why}. It starts when that is over, or when no other run works and it is the next.`,
        waitsOn:
          living.length > 0 || longer === undefined
            ? await waitsOnHolders(input.stateRoot, living)
            : waitsOnNext(longer, []),
      };
}

/**
 * Which place the run gets now, or why it gets none. A light run takes that of its resource and leaves the
 * ordinary ones alone; any other takes an ordinary one in its turn, or a short one the place kept for them.
 */
export async function choosePlace(
  input: PlaceRequest,
  node: PlaceNode,
): Promise<{ refusal: PlaceRefusal } | { given: GivenPlace }> {
  const { stateRoot, concurrentRuns, waitId, needs = [] } = input;
  const { living, scopes, settled, busyWords, now } = node;
  const { line, raises, expected, turn, standing } = settled;
  const resources = await busyResources(input, node);
  const { busyWaiters, waiterNeeds } = resources;

  const inResourcePlace = await readResourcePlaces(stateRoot, living);
  const counted = living.filter(({ admissionId }) => !inResourcePlace.has(admissionId));
  const shortPlaces = shortPlacesOf({
    living: counted,
    held: await readShortPlace(stateRoot),
    concurrentRuns,
    now,
  });
  const taken =
    Math.max(living.length, scopes.length) -
    inResourcePlace.size -
    shortPlaces.within.length;

  const blind = blindToFreePlace({
    line,
    expected,
    concurrentRuns,
    taken,
    beside: inResourcePlace.size,
    now,
  });
  const isLight = ({ waitId: id }: RunWaiter) => expected.get(id)?.resourcePlace === true;
  /* One measurement answers the whole ask: on macOS each starts a program. */
  let measured: Promise<FreeMemory> | undefined;
  const measure = () => {
    measured ??= freeMemory(input, living);
    return measured;
  };
  const asked = {
    able: readyRuns({
      ...settled,
      busyWords,
      busyWaiters: new Set([...busyWaiters, ...blind]),
    }),
    expected,
    standing,
    now,
    available: async () => (await measure()).available,
    alone: living.length === 0,
    placeFree: taken < concurrentRuns,
  };
  await keepRunRest(stateRoot, {
    waitId,
    takesShortPlace: !input.short?.whyOrdinary,
    line,
    now,
    turns: async (isSomebodyAsleep) => ({
      ready: isSomebodyAsleep
        ? (await turnsByMemory({ ...asked, waitId: undefined, beside: true })).able
        : asked.able,
      expected,
      needs: waiterNeeds,
      standing,
      now,
    }),
    isBehindRaised: (id) => standsBehindRaised(raises, id) || busyWords.size > 0,
    waitsOn: async (asleep) => {
      const [first] = asked.able.filter((waiter) => !isLight(waiter));
      const others = Object.fromEntries(
        (
          await Promise.all(
            asleep.map(async (id) => {
              const on = await resources.waitsOnBusy(waiterNeeds.get(id) ?? []);
              return on === null ? [] : [[id, on] as const];
            }),
          )
        ).flat(),
      );
      return restingWaitsOn(
        taken >= concurrentRuns || first === undefined
          ? await waitsOnHolders(stateRoot, counted, {
              unregistered: taken > counted.length,
            })
          : waitsOnNext(first, expected.get(first.waitId)?.deliveries ?? []),
        others,
      );
    },
  });
  if (resources.refusal !== null) return { refusal: resources.refusal };
  const {
    able,
    next: equalForAll,
    waitedFor,
  } = await turnsByMemory({
    ...asked,
    waitId,
    beside: input.expected?.resourcePlace === true || input.short !== undefined,
  });
  if (
    waitedFor !== null &&
    input.outOfTurn === undefined &&
    !able.some((waiter) => waiter.waitId === waitId)
  )
    return { refusal: refusalBehindMemory(settled, waitedFor, waitId) };
  const ready = able.filter((waiter) => !isLight(waiter));
  const next = turnWithNext(
    turn,
    line,
    equalForAll.filter((waiter) => !isLight(waiter)),
    standing,
  );
  const given = {
    shortPlaces,
    taken,
    turn: await keepDeliveryTurn(stateRoot, line, turn, next),
  };
  const forResource = { ready: able, expected, needs: waiterNeeds, standing, now };
  const firsts = [
    ready[0],
    able.find(
      (waiter) =>
        isLight(waiter) &&
        firstForResource(forResource, {
          needs: waiterNeeds.get(waiter.waitId) ?? [],
          waitId: waiter.waitId,
        }) === null,
    ),
  ];

  if (input.expected?.resourcePlace === true) {
    const refusal =
      refusalInResourceTurn(forResource, { needs, waitId }) ??
      (await refusalOnBusyMachine(input, node, firsts, waitedFor, measure));
    return refusal === null
      ? { given: { ...given, kind: 'resource', ready: rivalsFor(forResource, needs) } }
      : { refusal };
  }
  const refused = refusalInTurn({
    ...input,
    living: counted,
    scopes,
    limit: concurrentRuns + (input.outOfTurn ? RUNS_ABOVE_LIMIT : 0),
    taken,
    line,
    raises,
    ready,
    standing,
  });
  const refusal =
    (refused === null
      ? null
      : await refusalUnlessShort(input, refused, {
          ...node,
          shortPlaces,
          ordinary: counted.filter((entry) => !shortPlaces.within.includes(entry)),
          taken,
          ready,
        })) ?? (await refusalOnBusyMachine(input, node, firsts, waitedFor, measure));
  return refusal === null
    ? { given: { ...given, kind: refused === null ? 'ordinary' : 'short', ready } }
    : { refusal };
}
