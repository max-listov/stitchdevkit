import { randomUUID } from 'node:crypto';
import type { Actor } from '../../../src/actor.ts';
import type { ProcessInstanceProbe } from './admission-process.ts';
import { changeRunRaises, type RunWaiter } from './admission-queue.ts';
import {
  RUN_RAISE_MAX_SECONDS,
  type RunRaise,
  type RunRaiseTarget,
  raiseOf,
} from './run-raises.ts';
import { RunWorkloadError, type RunWorkloadErrorCode } from './workload/errors.ts';

/** What a caller names: a project by its key, or one waiting run by its process or its id in the line. */
export type RunRaiseRequest = { project: string } | { run: string };

interface RunRaiseChange {
  raise: RunRaise;
  /** The waiting runs it covers, first in line first, by their id in the line. */
  runs: string[];
}

type RaiseInput = {
  stateRoot: string;
  target: RunRaiseRequest;
  now?: () => Date;
  signal?: AbortSignal;
  waitMs?: number;
} & ProcessInstanceProbe;

/** Longer than any process id, so eight digits are the start of an id in the line. */
const PROCESS_ID = /^\d{1,7}$/u;

/** Whether a caller means this run: a process id is that and never the start of somebody's id. */
export const isRunNamed = (
  { pid, waitId }: Pick<RunWaiter, 'pid' | 'waitId'>,
  named: string,
): boolean => (PROCESS_ID.test(named) ? String(pid) === named : waitId.startsWith(named));

/** The one waiting run a caller names by its process or by its id in the line. */
export function waitingRunNamed(
  waiters: readonly RunWaiter[],
  named: string,
  refusal: { absent: RunWorkloadErrorCode; several: RunWorkloadErrorCode },
): RunWaiter {
  const found = waiters.filter((waiter) => isRunNamed(waiter, named));
  if (found.length === 1 && found[0]) return found[0];
  const line = waiters
    .map((waiter) => `PID ${waiter.pid} ${JSON.stringify(waiter.label)}`)
    .join(', ');
  throw new RunWorkloadError(
    found.length === 0 ? refusal.absent : refusal.several,
    found.length === 0
      ? `no waiting run is ${named}; waiting now: ${line || 'nobody'}`
      : `${named} is ${found.length} waiting runs: name the PID`,
  );
}

function targetOf(
  waiters: readonly RunWaiter[],
  request: RunRaiseRequest,
): RunRaiseTarget {
  if ('project' in request) return { kind: 'project', project: request.project };
  const { waitId, label } = waitingRunNamed(waiters, request.run, {
    absent: 'run-raise-target-not-found',
    several: 'run-raise-target-ambiguous',
  });
  return { kind: 'run', waitId, label };
}

const sameTarget = (left: RunRaiseTarget, right: RunRaiseTarget): boolean =>
  left.kind === 'project'
    ? right.kind === 'project' && left.project === right.project
    : right.kind === 'run' && left.waitId === right.waitId;

/**
 * Put a project, or one waiting run, first in the node's line until a time. Raised again, it takes
 * the new words and the new time. An agent names the message or recording that asked for it: the
 * node cannot check the word, so it keeps where to check it.
 */
export async function raiseRuns(
  input: RaiseInput & {
    seconds: number;
    reason: string;
    source: string | null;
    actor: Actor | null;
  },
): Promise<RunRaiseChange> {
  if (
    !Number.isInteger(input.seconds) ||
    input.seconds < 1 ||
    input.seconds > RUN_RAISE_MAX_SECONDS
  )
    throw new RunWorkloadError(
      'run-raise-term-invalid',
      `a raise lasts from a second to ${RUN_RAISE_MAX_SECONDS / 3_600} hours`,
    );
  if (input.source === null && input.actor?.kind === 'agent')
    throw new RunWorkloadError(
      'run-raise-source-required',
      'an agent raises a run on the word of a person: name their message or recording with --source',
    );
  const clock = input.now ?? (() => new Date());
  const now = clock();
  let raise: RunRaise | null = null;
  const { line, raises } = await changeRunRaises(
    { ...input, now: clock },
    (waiters, before) => {
      const target = targetOf(waiters, input.target);
      const made: RunRaise = {
        id: randomUUID(),
        target,
        reason: input.reason,
        source: input.source,
        actor: input.actor,
        raisedAt: now.toISOString(),
        until: new Date(now.getTime() + input.seconds * 1_000).toISOString(),
      };
      raise = made;
      return { ...before, raises: [...endedAt(before.raises, target, now), made] };
    },
  );
  return changeOf(raise, line, raises);
}

/** End a raise before its time; what it covered stands in the ordinary order at once. */
export async function lowerRuns(input: RaiseInput): Promise<RunRaiseChange> {
  const clock = input.now ?? (() => new Date());
  const now = clock();
  let raise: RunRaise | null = null;
  let runs: string[] = [];
  await changeRunRaises({ ...input, now: clock }, (waiters, before) => {
    const target = targetOf(waiters, input.target);
    const found = before.raises.find(
      (entry) =>
        sameTarget(entry.target, target) && Date.parse(entry.until) > now.getTime(),
    );
    if (found === undefined)
      throw new RunWorkloadError(
        'run-raise-target-not-found',
        `${target.kind === 'project' ? target.project : target.label} is not raised`,
      );
    raise = { ...found, until: now.toISOString() };
    runs = waiters
      .filter((waiter) => raiseOf(before, waiter.waitId)?.id === found.id)
      .map((waiter) => waiter.waitId);
    return { ...before, raises: endedAt(before.raises, target, now) };
  });
  if (raise === null) throw new Error('run-raise-not-made');
  return { raise, runs };
}

/** The raises with the ones of a target ended now: a holder keeps saying whom it was raised by. */
function endedAt(
  raises: readonly RunRaise[],
  target: RunRaiseTarget,
  now: Date,
): RunRaise[] {
  return raises.map((raise) =>
    sameTarget(raise.target, target) && Date.parse(raise.until) > now.getTime()
      ? { ...raise, until: now.toISOString() }
      : raise,
  );
}

function changeOf(
  raise: RunRaise | null,
  line: readonly RunWaiter[],
  raises: Parameters<typeof raiseOf>[0],
): RunRaiseChange {
  if (raise === null) throw new Error('run-raise-not-made');
  return {
    raise,
    runs: line
      .filter((waiter) => raiseOf(raises, waiter.waitId)?.id === raise.id)
      .map((waiter) => waiter.waitId),
  };
}
