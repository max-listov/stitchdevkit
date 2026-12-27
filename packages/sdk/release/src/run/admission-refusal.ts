import { type RunMemoryRequest, runMemoryRefusal } from './admission-memory.ts';
import type { RunWaiter } from './admission-queue.ts';
import type { RunAdmissionRegistry } from './admission-registry.ts';
import { type OutOfTurnRequest, RUNS_ABOVE_LIMIT } from './run-out-of-turn.ts';
import { readRunPlaceRecord } from './run-place-record.ts';
import {
  describeRunRaise,
  type RunRaise,
  type RunRaises,
  raiseOf,
} from './run-raises.ts';

/** Who holds the places of a node that has none left. */
function describeFullNode(node: {
  concurrentRuns: number;
  outOfTurn?: OutOfTurnRequest;
  living: RunAdmissionRegistry['admissions'];
  scopes: readonly string[];
  limit: number;
}): string {
  const { living, scopes } = node;
  const unregistered =
    living.length < node.limit
      ? ` The registry holds ${living.length} living run(s); the rest is alive in ${scopes.join(', ')}. A scope whose run is gone keeps its memory limit and its place until it is stopped: systemctl stop ${scopes.join(' ')}`
      : '';
  const holders = living.map(
    (entry) =>
      `PID ${entry.pid}: ${JSON.stringify(entry.label)}${entry.workload ? ` in ${entry.workload.unit}` : ''}`,
  );
  const occupied = [
    ...(holders.length ? [`Registered holders: ${holders.join('; ')}.`] : []),
    ...(scopes.length && !unregistered ? [`Live scopes: ${scopes.join(', ')}.`] : []),
  ].join(' ');
  return `this node admits ${node.concurrentRuns} concurrent run(s)${node.outOfTurn ? ` and ${RUNS_ABOVE_LIMIT} out of turn` : ''} and is holding that many; the policy that names the number is the same one that sizes each run's budget. ${occupied}${unregistered}`;
}

/** The refusal of a run that does not fit beside what the holders were promised, or `null`. */
export async function memoryBesideHolders(
  stateRoot: string,
  memory: RunMemoryRequest,
  living: RunAdmissionRegistry['admissions'],
): Promise<{ reason: string; detail: string } | null> {
  /* What the holders use is read before what is free: use that grows in between is counted twice, never missed. */
  const held = await Promise.all(
    living.map(async ({ admissionId: id, budget, workload }) => {
      const scope = workload ?? (await readRunPlaceRecord(stateRoot, id));
      return {
        budget,
        usedBytes: scope ? await memory.measureUsedBytes?.(scope) : null,
      };
    }),
  );
  return runMemoryRefusal({
    request: memory.budget,
    availableBytes: await memory.measureAvailableBytes(),
    held,
  });
}

/**
 * Whose turn a free place is. A run that waits for another one of its own word (`busyWords`) or
 * for a shared resource that is currently held (`busyWaiters`) cannot take it, so it leaves the
 * place to whoever is next.
 */
function headOfLine(
  line: readonly RunWaiter[],
  raises: RunRaises,
  busyWords: ReadonlySet<string>,
  busyWaiters: ReadonlySet<string>,
): RunWaiter | undefined {
  return line.find(({ waitId }) => {
    if (busyWaiters.has(waitId)) return false;
    const raise = raiseOf(raises, waitId);
    return raise?.target.kind !== 'run' || !busyWords.has(raise.source ?? '');
  });
}

/** Why a run gets no ordinary place now: none is free, or another run is before it in the line. */
export function refusalInTurn(node: {
  concurrentRuns: number;
  outOfTurn?: OutOfTurnRequest;
  living: RunAdmissionRegistry['admissions'];
  scopes: readonly string[];
  limit: number;
  taken: number;
  line: readonly RunWaiter[];
  raises: RunRaises;
  busyWords: ReadonlySet<string>;
  busyWaiters?: ReadonlySet<string>;
  waitId?: string;
}): { reason: string; detail: string } | null {
  const { line, raises, waitId } = node;
  if (node.taken >= node.limit)
    return { reason: 'run-admission-full', detail: describeFullNode(node) };
  const first = headOfLine(line, raises, node.busyWords, node.busyWaiters ?? new Set());
  if (!first || first.waitId === waitId || node.outOfTurn !== undefined) return null;
  const position = line.findIndex((waiter) => waiter.waitId === waitId);
  return {
    reason: 'run-admission-queued',
    detail: `the place goes to the first in line: ${describeWaiter(first, raiseOf(raises, first.waitId))}${position > 0 ? `; this run is number ${position + 1} of ${line.length}` : `; ${line.length} run(s) wait before this one`}.`,
  };
}

function describeWaiter(
  waiter: {
    label: string;
    pid: number;
    project: string | null;
    priority: number;
    waitingSince: string;
  },
  raise: RunRaise | null,
): string {
  const project = waiter.project === null ? '' : ` of ${waiter.project}`;
  const priority =
    raise !== null
      ? `, ${describeRunRaise(raise)}`
      : waiter.priority > 0
        ? `, priority ${waiter.priority}`
        : '';
  return `PID ${waiter.pid}: ${JSON.stringify(waiter.label)}${project}, waiting since ${waiter.waitingSince}${priority}`;
}
