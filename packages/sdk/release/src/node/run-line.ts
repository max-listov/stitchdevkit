import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import type { WaitsOn } from '../run/run-waits.ts';
import { NODE_STATE_LOCK_WAIT_MS, NodeStateLockTimeoutError } from './state-lock.ts';

export interface NodeRunWait {
  /** How long to stand in line: `DEFAULT_NODE_RUN_WAIT_SECONDS` when not named, `0` refuses at once. */
  seconds?: number;
  report?: (line: string) => void;
  /** What a test replaces: the pause between two asks, and the clock the wait is measured by. */
  pause?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  /** Told by how much the wait grew each time, for a caller that bounds the whole launch. */
  extended?: (ms: number) => void;
}

/**
 * How long a run stands in the node's line when its caller names no wait: two hours, longer than a
 * whole release of any project on the node. A caller that wants a taken place refused at once says
 * so (`wait: { seconds: 0 }`, `devkit run --no-wait`, `DEVKIT_GATE_WAIT_SECONDS=0`); a run on a
 * shared node otherwise waits its turn rather than asking a neighbour to stop.
 */
export const DEFAULT_NODE_RUN_WAIT_SECONDS = 7_200;

/**
 * A place given back and a run that leaves the line end the pause at once (`untilPlacesChange`). The clock is for
 * what nobody announces: the memory, the disk and the load of the machine, a lock of another program, a run that
 * was killed with its place. Of a line only the runs that may be next ask, and the others sleep.
 */
const WAIT_POLL_MS = 5_000;
const WAIT_REPEAT_MS = 60_000;
/** The entry in the line says a longer wait in steps of this, not at every ask. */
const WAIT_EXTENSION_WRITTEN_MS = 60_000;

/**
 * An admission refusal that clears by itself: the place is held, another run is before this one in
 * line, or the memory or disk the run needs is in use by others. A run that waits outlasts it; one
 * that asked not to wait is refused with it at once.
 */
const BUSY_ADMISSION_REASONS: ReadonlySet<string> = new Set([
  'run-admission-full',
  'run-admission-queued',
  'run-admission-resource-busy',
  'run-admission-machine-busy',
  'run-admission-start-gap',
  'run-admission-lock-busy',
  'run-out-of-turn-busy',
  'run-workload-headroom-insufficient',
  'run-admission-disk-insufficient',
]);

export function admissionWaitsOut(reason: string): boolean {
  return BUSY_ADMISSION_REASONS.has(reason);
}

/** One-line description when the shared `run-admissions` lock is held past one write window. */
export function describeAdmissionLockBusy(error: NodeStateLockTimeoutError): string {
  const holder = error.holder;
  const holderText = holder ? ` (PID ${holder.pid}, since ${holder.acquiredAt})` : '';
  return `run-admission-lock-busy: ${error.lockName} lock is held by another writer on this node${holderText}`;
}

/**
 * An ask the run can wait out, with what it says to whoever reads the wait, and what the caller keeps of it.
 * `waitsFor` names what the run waits for when the message carries readings that move on every ask
 * (memory and disk figures): the wait is said again when that changes, not when a figure does.
 */
export type BusyAttempt<Detail extends object = object> = {
  status: 'busy';
  message: string;
  waitsFor?: string;
  /** Others were raised before this run: the time it stands behind them is not of its wait. */
  behindRaised?: boolean;
  /** Whom or what it waits for, kept with the run (`run-waits.ts`). */
  waitsOn?: WaitsOn;
} & Detail;

const combineFailure = (first: unknown, second: unknown, detail: string) =>
  new AggregateError(
    [first, second],
    `${first instanceof Error ? first.message : String(first)}\n${detail}: ${second instanceof Error ? second.message : String(second)}`,
    { cause: first },
  );

/** The run's entry in the line; `extend` writes how long it waits now, for whoever reads the line. */
export interface LineEntry {
  waitId: string;
  leave: () => Promise<unknown>;
  extend?: (waitSeconds: number) => Promise<void>;
  /** The pause before the next ask, when the line can end it early. */
  pause?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** How far the wait of a run is. */
export interface LineWait {
  /** The time it has stood in the line, and by how much its caller's limit grew (`behindRaised`). */
  readonly waitedMs: number;
  readonly extensionMs: number;
  /** After how long it last said that it waits. */
  readonly saidMs: number;
}

/** It asks so often from its place in the line before it sleeps: one that was woken stays awake for a moment. */
const ASKS_BEFORE_REST = 2;

/** Whether the longer wait was written; a lock held by others leaves it for the next ask. */
async function sayExtension(entry: LineEntry, waitSeconds: number): Promise<boolean> {
  try {
    await entry.extend?.(waitSeconds);
    return true;
  } catch (error) {
    if (error instanceof NodeStateLockTimeoutError) return false;
    throw error;
  }
}

/**
 * Ask until the node answers something other than «busy», standing in its line from the first busy
 * answer to the end of the wait, however it ends. The one loop every heavy run waits in: the place
 * of `takeNodeRunPlace`, the workload of `runNodeWorkload`. A wait of 0 answers the first busy ask's
 * refusal; a wait that runs out answers the last one with the time it waited. The time a run stands
 * behind raised ones (`run-raises.ts`) is added to its wait, so putting one project first ends
 * nobody's wait early.
 */
export async function standInNodeLine<Outcome, Detail extends object = object>(input: {
  label: string;
  wait?: NodeRunWait;
  /** Where the wait is said: who the run waits for, when that changes and once a minute. */
  report: (line: string) => void;
  signal?: AbortSignal;
  /** One ask of the node, as the entry `waitId` when the run stands in line. */
  ask: (
    waitId: string | undefined,
    lockWaitMs?: number,
  ) => Promise<Outcome | BusyAttempt<Detail>>;
  /** Stand in the node's line; `null` on a node that has none. */
  enter: (waitSeconds: number, lockWaitMs?: number) => Promise<LineEntry | null>;
  /** The refusal the wait ends with, from the last busy ask: at once (`waited` null) or when its time ran out. */
  refuse: (last: BusyAttempt<Detail>, waited: string | null) => Outcome;
  /** Give back what an ask granted, when leaving the line fails after it. */
  giveBack: (outcome: Outcome) => Promise<void>;
  /** The wait of a run that slept and goes on with it (`command-rest.ts`). */
  resumed?: LineWait & { readonly entry: LineEntry };
  /** Sleep instead of asking again; returns when the run stays awake. */
  rest?: (
    entry: LineEntry,
    wait: LineWait & { readonly seconds: number },
  ) => Promise<void>;
}): Promise<Outcome> {
  const wait = input.wait ?? {};
  const seconds = wait.seconds ?? DEFAULT_NODE_RUN_WAIT_SECONDS;
  const report = wait.report ?? input.report;
  const now = wait.now ?? (() => performance.now());
  const { resumed } = input;
  const began = now() - (resumed?.waitedMs ?? 0);
  let extensionMs = resumed?.extensionMs ?? 0;
  let writtenExtensionMs = 0;
  /** When the run was last told that it stands behind raised ones; the time since is added. */
  let behindRaisedAt: number | null = null;
  const deadline = () => began + seconds * 1_000 + extensionMs;
  const waitedOut = (at: number) =>
    `Waited ${Math.round((at - began) / 1_000)} s of ${allowed()} s for the place.`;
  const allowed = () => Math.round(seconds + extensionMs / 1_000);
  /** Why the wait is longer than the caller named, and that it goes on growing. */
  const behindRaised = () =>
    extensionMs === 0 && behindRaisedAt === null
      ? ''
      : ` (${seconds} s of its own; the time behind raised runs is added)`;
  let said: { waitsFor: string | null; at: number } | null =
    resumed === undefined ? null : { waitsFor: null, at: began + resumed.saidMs };
  let asksInLine = 0;
  /* In line from the first refusal the run outlasts, so a reader dates the wait by when it began. */
  let waiter: LineEntry | null = resumed?.entry ?? null;
  let answered: { value: Outcome } | null = null;
  let bodyError: { value: unknown } | null = null;
  const remainingLockWaitMs = (): number | undefined =>
    seconds === 0
      ? undefined
      : Math.max(1, Math.min(NODE_STATE_LOCK_WAIT_MS, Math.ceil(deadline() - now())));
  const isBusy = (value: Outcome | BusyAttempt<Detail>): value is BusyAttempt<Detail> =>
    typeof value === 'object' &&
    value !== null &&
    'status' in value &&
    value.status === 'busy';
  try {
    for (;;) {
      input.signal?.throwIfAborted();
      const attempt = await input.ask(waiter?.waitId, remainingLockWaitMs());
      if (waiter !== null) asksInLine += 1;
      if (!isBusy(attempt)) {
        answered = { value: attempt };
        return attempt;
      }
      let at = now();
      if (behindRaisedAt !== null) {
        extensionMs += at - behindRaisedAt;
        wait.extended?.(at - behindRaisedAt);
      }
      behindRaisedAt = seconds > 0 && attempt.behindRaised === true ? at : null;
      /*
       * Refused when the time is up, not one poll before it: a wait shorter than a poll was refused
       * at its first ask ("Waited 0 s of 5 s"), and every longer one lost its last part.
       */
      if (at >= deadline())
        return input.refuse(attempt, seconds === 0 ? null : waitedOut(at));
      const waitsFor = attempt.waitsFor ?? attempt.message;
      const reportWaiting = () => {
        if (
          said === null ||
          (said.waitsFor ?? waitsFor) !== waitsFor ||
          at - said.at >= WAIT_REPEAT_MS
        ) {
          report(
            `→ waiting for a run place, ${Math.round((at - began) / 1_000)} s of ${allowed()} s${behindRaised()}: ${attempt.message}`,
          );
          said = { waitsFor, at };
        }
      };
      const goToRest = async () => {
        if (waiter === null || asksInLine < ASKS_BEFORE_REST) return;
        await input.rest?.(waiter, {
          seconds,
          extensionMs,
          waitedMs: now() - began,
          saidMs: (said?.at ?? now()) - began,
        });
      };
      /*
       * When the admission lock itself stayed busy for a whole write window, tell the caller before
       * waiting again on `enter()` so long lock contention never looks like a 20 s silent hang.
       */
      if (attempt.waitsFor === 'run-admission-lock-busy') reportWaiting();
      if (waiter === null) {
        try {
          waiter = await input.enter(seconds, remainingLockWaitMs());
        } catch (error) {
          if (
            !(error instanceof NodeStateLockTimeoutError) ||
            error.lockName !== 'run-admissions'
          ) {
            throw error;
          }
          /*
           * The admission lock stayed busy while registering in `run-queue.json`. Keep waiting
           * within `--wait` and retry registration on the next pass rather than aborting.
           */
          at = now();
          if (at >= deadline()) return input.refuse(attempt, waitedOut(at));
        }
      }
      if (
        waiter !== null &&
        extensionMs - writtenExtensionMs >= WAIT_EXTENSION_WRITTEN_MS
      ) {
        const written = await sayExtension(waiter, allowed());
        if (written) writtenExtensionMs = extensionMs;
      }
      reportWaiting();
      await goToRest();
      const pause = wait.pause ?? waiter?.pause ?? sleepAbortable;
      await pause(Math.min(WAIT_POLL_MS, Math.max(0, deadline() - at)), input.signal);
    }
  } catch (error) {
    bodyError = { value: error };
    throw error;
  } finally {
    if (waiter !== null)
      await waiter.leave().catch(async (leaveError: unknown) => {
        if (answered)
          await input.giveBack(answered.value).catch((releaseError: unknown) => {
            throw combineFailure(
              leaveError,
              releaseError,
              'Wait-queue leave and place release failed',
            );
          });
        throw bodyError
          ? combineFailure(bodyError.value, leaveError, 'Wait and queue leave failed')
          : leaveError;
      });
  }
}
