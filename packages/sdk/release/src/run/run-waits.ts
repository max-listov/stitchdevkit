import type { RunWait } from '../../../src/run-times.ts';
import { type RunAdmissionRegistry, readRunAdmissions } from './admission-registry.ts';
import type {
  NodeQueueHolder,
  NodeQueueSnapshot,
  NodeQueueWaiter,
} from './node-queue.ts';
import { readRunExpected } from './run-expected.ts';
import { readRunLauncherRecord, readRunPlaceRecord } from './run-place-record.ts';

/*
 * Whom a run waited for, from one ask to the next. The time in line alone does not say what would have made it
 * shorter: a delivery that waited for its own build needs another order of its work, and one that waited for
 * the tests of another project needs to go before them.
 */

/** What a run that was told to wait waits for now; `holders` is `null` when that could not be said. */
export type WaitsOn = Pick<RunWait, 'resource' | 'holders'>;
type Holder = NonNullable<RunWait['holders']>[number];

/** Somebody holds it, and nothing says who: a lock taken outside the line, a scope nobody registered. */
const NOBODY_KNOWN: Holder = {
  id: null,
  label: null,
  project: null,
  deliveries: [],
};

const NAME_LENGTH = 200;

/** One line for a run that is before another: it has no place, and so no id a kept run has. */
export const waitsOnNext = (
  next: { label: string; project: string | null },
  deliveries: readonly string[],
): WaitsOn => ({
  resource: null,
  holders: [
    {
      id: null,
      label: next.label.slice(0, NAME_LENGTH),
      project: next.project?.slice(0, NAME_LENGTH) ?? null,
      deliveries: [...deliveries],
    },
  ],
});

/** The runs that hold places, as those that wait for them name them. */
export async function waitsOnHolders(
  stateRoot: string,
  living: readonly Pick<
    RunAdmissionRegistry['admissions'][number],
    'admissionId' | 'label'
  >[],
  over: { resource?: string; unregistered?: boolean } = {},
): Promise<WaitsOn> {
  const holders = await Promise.all(
    living.map(async ({ admissionId: id, label }): Promise<Holder> => {
      // tolerates: whom a run waited for is told after the fact; a broken record names the run without its project.
      const [place, launcher, expected] = await Promise.all([
        readRunPlaceRecord(stateRoot, id).catch(() => null),
        readRunLauncherRecord(stateRoot, id).catch(() => null),
        readRunExpected(stateRoot, id).catch(() => null),
      ]);
      const project = place?.project ?? launcher?.project ?? null;
      return {
        id,
        label: label.slice(0, NAME_LENGTH),
        project: project?.slice(0, NAME_LENGTH) ?? null,
        deliveries: [...(expected?.deliveries ?? [])],
      };
    }),
  );
  return {
    resource: over.resource ?? null,
    holders: over.unregistered === true ? [...holders, NOBODY_KNOWN] : holders,
  };
}

/** What a run waits for that has its place and not the memory: the others at work, when there are any. */
export async function waitsOnMemory(
  stateRoot: string | null,
  admissionId: string | undefined,
): Promise<WaitsOn> {
  if (stateRoot === null) return { resource: null, holders: null };
  const { admissions } = await readRunAdmissions(stateRoot);
  const others = admissions.filter((entry) => entry.admissionId !== admissionId);
  return others.length === 0
    ? { resource: null, holders: null }
    : await waitsOnHolders(stateRoot, others);
}

/** A wait this long is told by its first changes; what comes after them is not known. */
export const MOST_WAITS = 200;

type KeptWait = WaitsOn & { from: number };

/** Keeps what a run waited for, from its first ask to its place; `before` is what it knew when it slept. */
export function createWaitLog(
  now: () => number = Date.now,
  before: readonly KeptWait[] = [],
) {
  const began = now();
  const waits: KeptWait[] = [...before];
  return {
    kept: (): readonly KeptWait[] => waits,
    /** The answer to an ask; without `on` nothing new was learnt, and the wait goes on as it was. */
    waits(on?: WaitsOn): void {
      const last = waits.at(-1);
      if (waits.length >= MOST_WAITS) return;
      if (last !== undefined && on === undefined) return;
      const next: WaitsOn =
        on === undefined || waits.length === MOST_WAITS - 1
          ? { resource: null, holders: null }
          : on;
      if (
        last !== undefined &&
        Bun.deepEquals(
          { resource: last.resource, holders: last.holders },
          { resource: next.resource, holders: next.holders },
        )
      )
        return;
      waits.push({
        resource: next.resource,
        holders: next.holders,
        from: last === undefined ? began : Math.max(last.from, now()),
      });
    },
    /** The waits one after another without a gap; empty for a run that got its place at once. */
    ended(): RunWait[] {
      const until = now();
      return waits.map(({ from, ...on }, index) => ({
        ...on,
        startedAt: new Date(from).toISOString(),
        finishedAt: new Date(
          Math.max(from, waits[index + 1]?.from ?? until),
        ).toISOString(),
      }));
    },
  };
}

type Queue = Extract<NodeQueueSnapshot, { status: 'ok' }>;

const heldBy = ({ id, label, project }: NodeQueueHolder): Holder => ({
  id,
  label: label.slice(0, NAME_LENGTH),
  project,
  deliveries: [],
});

/**
 * What a run that still waits has waited for, as far as the line shows it now: since the last of those that
 * hold what it needs took it. Who held it before them the line does not say.
 */
export function waitsNow(queue: Queue, waiter: NodeQueueWaiter, now: Date): RunWait[] {
  const wanted = waiter.waitingForResource;
  const holding = queue.holders.filter(({ id, shortPlace, resourcePlace }) =>
    wanted === undefined
      ? !shortPlace && resourcePlace !== true
      : wanted.holder.kind === 'run' && wanted.holder.id === id,
  );
  const full = wanted !== undefined || holding.length >= queue.concurrentRuns;
  const next = queue.waiters.find(({ position }) => position < waiter.position);
  const on: WaitsOn = {
    resource: wanted?.resource ?? null,
    holders: full
      ? holding.length === 0
        ? [NOBODY_KNOWN]
        : holding.map(heldBy)
      : next === undefined
        ? null
        : (waitsOnNext(next, next.deliveries ?? []).holders ?? null),
  };
  const since = [
    waiter.waitingSince,
    ...(full ? holding.map(({ admittedAt }) => admittedAt) : []),
  ]
    .sort()
    .at(-1);
  const from = since ?? waiter.waitingSince;
  return [
    ...(from > waiter.waitingSince
      ? [
          {
            startedAt: waiter.waitingSince,
            finishedAt: from,
            resource: null,
            holders: null,
          },
        ]
      : []),
    { startedAt: from, finishedAt: now.toISOString(), ...on },
  ];
}
