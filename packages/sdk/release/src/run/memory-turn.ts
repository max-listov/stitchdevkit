import type { RunWaiter } from './admission-queue.ts';
import type { DeliveryStanding } from './delivery-turn.ts';
import type { MeasureHeld } from './promised-memory.ts';
import type { RunExpected } from './run-expected.ts';
import { RUN_WAITER_AGING_SECONDS } from './run-line-order.ts';
import { RAISED_PROJECT_PRIORITY } from './run-raises.ts';

/*
 * A run whose memory is not free does not hold the line. One that asked for 45 GB on a machine with 25 free stood
 * first for 36 minutes, both places were empty, and 33 runs that would have fitted waited behind it. So the runs that
 * fit go before it. Not for ever: a machine with short work all day never has that memory free, so after
 * `RUN_WAITER_AGING_SECONDS` nobody else starts until the run has its turn.
 */

const GIB = 1_024 ** 3;
export const gib = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GiB`;

/** The memory a run has to find free to start beside others, on a node without budgets. */
export interface MemoryNeed {
  readonly bytes: number;
  /** Where the number comes from and how to name another one, in words. */
  readonly from: string;
  /** What is free now; `null` when it could not be measured, which holds nobody back. */
  readonly available: () => Promise<number | null>;
  /** What the runs that work hold of the memory they were let in by (`promised-memory.ts`). */
  readonly measureHeld?: MeasureHeld;
}

/** Why the run does not fit now, or `null` when it does. */
export const memoryShortage = (
  { bytes, from }: Pick<MemoryNeed, 'bytes' | 'from'>,
  available: number | null,
  /** How much more is free and belongs to runs that work already. */
  promised = 0,
): string | null =>
  available === null || available >= bytes
    ? null
    : `it starts beside the others when its memory fits: it needs ${gib(bytes)}, and ${gib(available)} is free${promised === 0 ? '' : ` beside ${gib(promised)} promised to the runs that work`}. The number is ${from}`;

/** A word put it before the others: a person raised it, or its delivery goes first. */
const goesFirst = (
  { waitId, priority }: Pick<RunWaiter, 'waitId' | 'priority'>,
  standing: DeliveryStanding | null,
): boolean =>
  priority >= RAISED_PROJECT_PRIORITY || standing?.rights.has(waitId) === true;

/** Until when the runs that fit go before one that waits for memory since then: not at all before one put first. */
export const passedUntil = (
  waiter: Pick<RunWaiter, 'waitId' | 'priority'>,
  since: string,
  standing: DeliveryStanding | null,
): Date =>
  new Date(
    Date.parse(since) +
      (goesFirst(waiter, standing) ? 0 : RUN_WAITER_AGING_SECONDS * 1_000),
  );

interface Asked {
  /** The runs that could take a place, in their order, whatever memory they need. */
  readonly able: readonly RunWaiter[];
  readonly expected: ReadonlyMap<string, RunExpected>;
  readonly standing: DeliveryStanding | null;
  readonly now: Date;
  /** The run that asks. */
  readonly waitId: string | undefined;
  readonly available: () => Promise<number | null>;
  /** No run works, so the next one starts whatever memory is free. */
  readonly alone: boolean;
  readonly placeFree: boolean;
  /** It asks for a place beside the ordinary ones, so it may start before its turn at those. */
  readonly beside: boolean;
}

interface MemoryTurns {
  /** The runs whose turn it is, in their order; the one that asks stays in it though its memory is not free. */
  readonly able: readonly RunWaiter[];
  /** The same without that one, equal for whoever asks. */
  readonly next: readonly RunWaiter[];
  /** Nobody but the runs of `able` starts: this one waited its time out. */
  readonly waitedFor: RunWaiter | null;
}

/**
 * Whose turn it is while runs of the line wait for memory.
 *
 * One a person raised, or whose delivery goes first, is not passed: that word says it comes before the others. The
 * runs with such a word that stand before a run that is waited for still go before it.
 *
 * The memory is measured only for a run that could start by it: on macOS each question starts a program, and
 * every waiting run asks each few seconds under the lock of the line.
 */
export async function turnsByMemory(asked: Asked): Promise<MemoryTurns> {
  const { able, expected, standing, waitId, placeFree } = asked;
  const known = ({ waitId: id }: RunWaiter) => expected.get(id);
  const marked = able.filter((waiter) => known(waiter)?.shortOfMemory != null);
  if (marked.length === 0) return { able, next: able, waitedFor: null };

  const lacks = (waiter: RunWaiter, available: number | null) =>
    available !== null && (known(waiter)?.shortOfMemory?.bytes ?? 0) > available;

  const due = marked.find((waiter) => {
    const since = known(waiter)?.shortOfMemory?.since;
    return since !== undefined && passedUntil(waiter, since, standing) <= asked.now;
  });
  if (due !== undefined) {
    const hasPlace = placeFree || known(due)?.resourcePlace === true;
    if (hasPlace || due.waitId === waitId || lacks(due, await asked.available())) {
      const before = able.slice(0, able.indexOf(due));
      const turns = [...before.filter((waiter) => goesFirst(waiter, standing)), due];
      return { able: turns, next: turns, waitedFor: due };
    }
  }
  if (asked.alone) return { able, next: able, waitedFor: null };

  const others = able.filter((waiter) => !marked.includes(waiter));
  const own = marked.find((waiter) => waiter.waitId === waitId);
  const couldStart =
    asked.beside || (placeFree && (own !== undefined || others[0]?.waitId === waitId));
  const available = couldStart ? await asked.available() : 0;
  const passed = marked.filter((waiter) => lacks(waiter, available));
  const [first] = passed;
  if (first === undefined) return { able, next: able, waitedFor: null };
  /* An earlier DevKit waits behind every run before it, so to it the place of a passed one is not free. */
  const blind = able
    .slice(able.indexOf(first))
    .filter((waiter) => known(waiter)?.knowsNoMemoryTurn ?? !expected.has(waiter.waitId));
  const next = able.filter(
    (waiter) => !passed.includes(waiter) && !blind.includes(waiter),
  );
  return {
    able: able.filter((waiter) => waiter === own || next.includes(waiter)),
    next,
    waitedFor: null,
  };
}
