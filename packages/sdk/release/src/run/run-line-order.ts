import type { RunExpected } from './run-expected.ts';
import { RAISED_RUN_PRIORITY } from './run-raises.ts';

/**
 * How long a run is passed by later arrivals of a higher priority, or by shorter ones of its own,
 * before it stops being passed.
 *
 * Priorities alone starve: while the first project keeps arriving, a run of any other never reaches
 * the head of the line and ends on its own wait limit. After this long its entry takes the highest
 * priority, so it stands behind the runs that waited longer than it and ahead of everyone who came
 * later, whatever their project. The entry itself is rewritten, because every DevKit installed on the
 * node orders the line by what the file says.
 */
export const RUN_WAITER_AGING_SECONDS = 1_800;

/** So many short runs may take an ordinary place before the long run that is next; then it is its turn. */
export const SHORT_RUNS_BEFORE_LONG = 3;

interface Standing {
  readonly waitId: string;
  readonly priority: number;
  readonly waitingSince: string;
}

/** Whether a run has waited so long that nobody who came later passes it. */
export const hasAged = (waiter: Pick<Standing, 'waitingSince'>, now: Date): boolean =>
  now.getTime() - Date.parse(waiter.waitingSince) >= RUN_WAITER_AGING_SECONDS * 1_000;

/**
 * The order the ordinary places are given in:
 *
 * 1. a run raised by name;
 * 2. the short ones, a raised project or not: each is over in minutes. Once
 *    `SHORT_RUNS_BEFORE_LONG` of them took a place from the long run that is next, it goes before them;
 * 3. the others: the higher priority, then the one that has aged, then the one that is usually
 *    shorter, then the earlier.
 *
 * A run that takes the place of its resource (`resource-place.ts`) asks for none of these. It stands
 * after the named ones and before the rest, and nobody waits behind it.
 *
 * Runs of an earlier DevKit wait in the same line and order it by the priority and the arrival alone.
 * The place still never stands free between the two orders: the first here is either a run of this
 * version, which takes it, or one of an earlier version that is first in its own order too. That is
 * why a run without a record is never put before the short ones, and is the last of its equals.
 */
export function orderRunWaiters<Waiter extends Standing>(
  waiters: readonly Waiter[],
  known: { expected: ReadonlyMap<string, RunExpected>; now: Date },
): Waiter[] {
  const { expected, now } = known;
  const usual = ({ waitId }: Waiter) =>
    expected.get(waitId)?.usualMs ?? Number.MAX_SAFE_INTEGER;
  const inOrder = [...waiters].sort(
    (left, right) =>
      right.priority - left.priority ||
      Number(hasAged(right, now)) - Number(hasAged(left, now)) ||
      (hasAged(left, now) ? 0 : usual(left) - usual(right)) ||
      left.waitingSince.localeCompare(right.waitingSince) ||
      left.waitId.localeCompare(right.waitId),
  );
  const named = inOrder.filter(({ priority }) => priority >= RAISED_RUN_PRIORITY);
  const unnamed = inOrder.slice(named.length);
  const isBeside = ({ waitId }: Waiter) => expected.get(waitId)?.resourcePlace === true;
  const beside = unnamed.filter(isBeside);
  const others = unnamed.filter((waiter) => !isBeside(waiter));
  const isShort = ({ waitId }: Waiter) => expected.get(waitId)?.short === true;
  const short = others.filter(isShort);
  const long = others.filter((waiter) => !isShort(waiter));
  const next = long[0];
  const itsTurn =
    next !== undefined &&
    (expected.get(next.waitId)?.passed ?? 0) >= SHORT_RUNS_BEFORE_LONG;
  return itsTurn
    ? [...named, ...beside, next, ...short, ...long.slice(1)]
    : [...named, ...beside, ...short, ...long];
}

/** The long run a short one passes when it takes an ordinary place, or `null`. */
export function passedByShort<Waiter extends Standing>(
  line: readonly Waiter[],
  expected: ReadonlyMap<string, RunExpected>,
): { waitId: string; expected: RunExpected } | null {
  const next = line.find(
    ({ waitId, priority }) =>
      priority < RAISED_RUN_PRIORITY &&
      expected.get(waitId)?.short !== true &&
      expected.get(waitId)?.resourcePlace !== true,
  );
  const known = next && expected.get(next.waitId);
  return next && known ? { waitId: next.waitId, expected: known } : null;
}
