import type { RunProgressKind } from '../../../src/run-progress-contract.ts';
import type { RunTime } from '../../../src/run-times.ts';
import type { RunAdmissionRegistry } from './admission-registry.ts';
import type { DeliveryStanding } from './delivery-turn.ts';
import { type RunExpected, readRunExpected } from './run-expected.ts';
import { hasAged } from './run-line-order.ts';
import { RAISED_PROJECT_PRIORITY } from './run-raises.ts';

/**
 * The place a shared resource gives by itself, beside the ordinary ones.
 *
 * The ordinary places are counted so that the work of the runs fits the processors. A run that looks at a
 * screen, a phone or a virtual machine mostly waits for it, and it held such a place all the same: two
 * checks at two thirds of a processor each closed a machine of eighteen for everybody. The resource it
 * declares with `--needs` lets one run work at a time already, so that is the only place such a run takes.
 *
 * A run cannot say of itself that it is light: its finished runs say it, as they say that a run is short
 * (`short-place.ts`). A build that needs the compiler of the project for itself keeps its ordinary place,
 * whatever its runs say: the simulator it starts works for the system and is not measured with it.
 */
export const LIGHT_RUN_PROCESSORS = 1;
/** How many of its last runs are looked at: most of them have to be light. */
const LIGHT_RUN_LAST = 10;
/** The runs of the label it takes while no run of the command was measured. */
const LIGHT_RUNS_TELLING = 3;
/** A run that broke off sooner says nothing of the work it does. */
const LIGHT_RUN_LEAST_MS = 10_000;

/** The runs that say how much of the processors such a run takes; one stopped from outside does not. */
const measuredOf = (runs: readonly RunTime[]): number[] =>
  runs
    .flatMap(({ status, usage, durationMs }) =>
      status !== 'aborted' && durationMs >= LIGHT_RUN_LEAST_MS && usage?.cpuMs != null
        ? [usage.cpuMs / durationMs]
        : [],
    )
    .slice(-LIGHT_RUN_LAST);

/**
 * How many processors each of the last runs of this command took. Those of the label answer while no run of
 * the command was measured. A failed run counts: it did the work until then.
 */
function processorsOf(runs: readonly RunTime[], command: string | undefined): number[] {
  const own = measuredOf(
    runs.filter((run) => command !== undefined && run.command === command),
  );
  const label = own.length > 0 ? [] : measuredOf(runs);
  return label.length >= LIGHT_RUNS_TELLING ? label : own;
}

/** How many processors such a run takes on average, or `null` when nothing says it. */
export function usualProcessors(
  runs: readonly RunTime[],
  command: string | undefined,
): number | null {
  const telling = processorsOf(runs, command);
  return telling.length === 0
    ? null
    : telling.reduce((total, processors) => total + processors, 0) / telling.length;
}

/** Whether the finished runs of this command took no more than one processor, most of them; no build is light. */
export function isLightRun(
  runs: readonly RunTime[],
  command: string | undefined,
  kind: RunProgressKind | null = null,
): boolean {
  if (kind === 'build') return false;
  const telling = processorsOf(runs, command);
  const light = telling.filter((processors) => processors <= LIGHT_RUN_PROCESSORS);
  return light.length * 2 > telling.length;
}

/** The living runs that hold the place of their resource and no ordinary one. */
export async function readResourcePlaces(
  stateRoot: string,
  living: RunAdmissionRegistry['admissions'],
): Promise<ReadonlySet<string>> {
  const held = await Promise.all(
    living.map(async ({ admissionId }) =>
      (await readRunExpected(stateRoot, admissionId))?.resourcePlace === true
        ? [admissionId]
        : [],
    ),
  );
  return new Set(held.flat());
}

/**
 * The runs of the line that would refuse a free place: a DevKit without places of resources counts every
 * holder, so to it the node is full while light runs work. The place goes to the next one meanwhile, or it
 * would stand free for nobody. A run that has waited half an hour is waited for all the same.
 */
export function blindToFreePlace(node: {
  readonly line: readonly Pick<Standing, 'waitId' | 'waitingSince'>[];
  readonly expected: ReadonlyMap<string, RunExpected>;
  readonly concurrentRuns: number;
  /** How many ordinary places are held, and how many of resources. */
  readonly taken: number;
  readonly beside: number;
  readonly now: Date;
}): string[] {
  const { line, expected, concurrentRuns, taken, beside, now } = node;
  if (taken >= concurrentRuns || taken + beside < concurrentRuns) return [];
  return line
    .filter(
      (waiter) =>
        (expected.get(waiter.waitId)?.countsEveryHolder ??
          !expected.has(waiter.waitId)) &&
        !hasAged(waiter, now),
    )
    .map(({ waitId }) => waitId);
}

interface Standing {
  readonly waitId: string;
  readonly priority: number;
  readonly waitingSince: string;
}

/** What has to be known of the line to say whose turn a resource is. */
export interface ResourceLine<Waiter extends Standing> {
  /** The runs that could start now, in the order of the line. */
  readonly ready: readonly Waiter[];
  readonly expected: ReadonlyMap<string, RunExpected>;
  readonly needs: ReadonlyMap<string, readonly string[]>;
  readonly standing: DeliveryStanding | null;
  readonly now: Date;
}

/** The runs of the line that need one of these resources too. */
export const rivalsFor = <Waiter extends Standing>(
  { ready, needs }: ResourceLine<Waiter>,
  wanted: readonly string[],
): Waiter[] =>
  ready.filter(({ waitId }) => needs.get(waitId)?.some((name) => wanted.includes(name)));

/**
 * The run a free resource goes to before the light one that asks, or `null` when it may have it.
 *
 * Light runs take it in the order of the line. One that waits for an ordinary place as well is passed,
 * because the resource would stand idle until that place is free; but not for ever: it goes first once it
 * was raised, once its delivery goes first, or once it has waited half an hour.
 */
export function firstForResource<Waiter extends Standing>(
  line: ResourceLine<Waiter>,
  asking: { needs: readonly string[]; waitId: string | undefined },
): Waiter | null {
  const { expected, standing, now } = line;
  const rivals = rivalsFor(line, asking.needs);
  const own = rivals.find(({ waitId }) => waitId === asking.waitId);
  const isLight = ({ waitId }: Waiter) => expected.get(waitId)?.resourcePlace === true;
  const isRaised = (waiter: Waiter | undefined) =>
    waiter !== undefined && waiter.priority >= RAISED_PROJECT_PRIORITY;
  const goesFirst = (waiter: Waiter | undefined) =>
    waiter !== undefined && standing?.rights.has(waiter.waitId) === true;
  const isBefore = (waiter: Waiter): boolean =>
    isRaised(waiter) || isRaised(own)
      ? waiter.priority > (own?.priority ?? 0)
      : goesFirst(waiter) !== goesFirst(own)
        ? goesFirst(waiter)
        : hasAged(waiter, now) &&
          (own === undefined || waiter.waitingSince < own.waitingSince);
  const light = rivals.filter(isLight);
  const [next] = light;
  return (
    rivals.find((waiter) => !isLight(waiter) && isBefore(waiter)) ??
    (next === undefined || next === own ? null : next)
  );
}
