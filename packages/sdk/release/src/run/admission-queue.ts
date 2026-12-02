import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { ProcessInstanceSchema } from 'stitchkit/process';
import type { WorkOwner } from 'stitchkit/service-host/work';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { mkdirExactMode, UtcInstantSchema } from '../../../src/index.ts';
import type { RunProgressKind } from '../../../src/run-progress-contract.ts';
import { withAdmissionLock } from './admission-lock.ts';
import {
  admissionProcessIsHeld,
  observeAdmissionProcess,
  type ProcessInstanceProbe,
} from './admission-process.ts';
import { RunBudgetSchema } from './envelope.ts';
import { type RunInitiator, runInitiatorOf } from './run-origin.ts';
import { removeRunWaiterMeta, writeRunWaiterMeta } from './run-place-record.ts';
import { RunWorkloadError } from './workload/errors.ts';
import type { RunScopeUnitSchema } from './workload/scope.ts';

/**
 * The runs standing in line for a place, written where the holders are, in the order they get it.
 *
 * The admission registry said who holds the node and nothing about who waits for it: a run with
 * `--wait` lived only as a process asking again every few seconds. A reader that wanted the queue
 * read command lines, which shows neither a gate waiting through its environment nor a script
 * waiting through the package, breaks when a flag is renamed, and dates a wait by the process
 * rather than by the moment it began. So a run that finds the place taken and decides to wait
 * writes itself here, under the admission lock, and takes itself out however its wait ends.
 * A waiter killed by a signal nothing catches leaves its entry behind; readers judge it by its
 * process identity, as they judge a holder, and the next waiter to enter removes it.
 *
 * The line is also the order of admission: a free place goes to the first living waiter
 * (`orderRunWaiters`: the higher priority first, then the earlier `waitingSince`), and a run that is
 * not first is refused as `run-admission-queued` however free the place is. Without it the place
 * went to whichever waiter asked first after it was given back, and a run that had waited an hour
 * lost it to one that arrived a second earlier than the next poll.
 */
const RunWaiterSchema = z.strictObject({
  waitId: z.uuid(),
  pid: z.number().int().positive(),
  /** What the run is, in the operator's words; the same label its place will carry. */
  label: z.string().min(1),
  /** When this run began to wait: the first ask that found the place taken. */
  waitingSince: UtcInstantSchema,
  /** How long it will wait before it gives up. */
  waitSeconds: z.number().int().positive(),
  process: ProcessInstanceSchema,
  /** The budget the place will give it, when the node declares one. */
  budget: RunBudgetSchema.optional(),
  /** The project of the directory the run was started in, from its passport, or `null`. */
  project: z.string().min(1).nullable(),
  /** The node's priority for that project (`run-priorities.json`); 0 when it names none. */
  priority: z.number().int().min(0),
});
export type RunWaiter = z.infer<typeof RunWaiterSchema>;

const RunQueueSchema = z.strictObject({
  schema: z.literal('run-queue/v1'),
  waiters: z.array(RunWaiterSchema),
});

export function runQueueFile(stateRoot: string): string {
  return path.join(stateRoot, 'run-queue.json');
}

/** The order the place is given in: the higher priority first, then the earlier wait, then the id. */
export function orderRunWaiters(waiters: readonly RunWaiter[]): RunWaiter[] {
  return [...waiters].sort(
    (left, right) =>
      right.priority - left.priority ||
      left.waitingSince.localeCompare(right.waitingSince) ||
      left.waitId.localeCompare(right.waitId),
  );
}

async function readQueue(stateRoot: string): Promise<RunWaiter[]> {
  const file = runQueueFile(stateRoot);
  const raw = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw new RunWorkloadError('run-waiters-unreadable', 'queue IO failed', {
      cause: error,
    });
  });
  if (raw === null) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (cause) {
    throw new RunWorkloadError('run-waiters-unreadable', `${file} does not parse`, {
      cause,
    });
  }
  const parsed = RunQueueSchema.safeParse(value);
  if (!parsed.success)
    throw new RunWorkloadError('run-waiters-unreadable', `${file} is not run-queue/v1`, {
      cause: parsed.error,
    });
  return parsed.data.waiters;
}

async function writeQueue(
  stateRoot: string,
  waiters: readonly RunWaiter[],
): Promise<void> {
  const file = runQueueFile(stateRoot);
  await mkdirExactMode(path.dirname(file), { mode: 0o750, recursive: true });
  /* Renamed over, as the holders' registry is: runs of two users share the directory. */
  await writeFileAtomic(
    file,
    `${JSON.stringify(
      RunQueueSchema.parse({
        schema: 'run-queue/v1',
        waiters: orderRunWaiters(waiters),
      }),
      null,
      2,
    )}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

async function living(
  waiters: readonly RunWaiter[],
  probe: ProcessInstanceProbe,
): Promise<RunWaiter[]> {
  const alive: RunWaiter[] = [];
  for (const waiter of waiters)
    if (await admissionProcessIsHeld(waiter, probe)) alive.push(waiter);
  return alive;
}

/**
 * The runs waiting for a place now, in the order they get it, without changing the files: a waiter
 * whose process is gone is not in line, whether or not anyone has removed its entry yet.
 */
export async function readRunWaiters(
  stateRoot: string,
  probe: ProcessInstanceProbe = {},
): Promise<RunWaiter[]> {
  return orderRunWaiters(await living(await readQueue(stateRoot), probe));
}

/**
 * How long a run is passed by later arrivals of a higher priority before it stops being passed.
 *
 * Priorities alone starve: while the first project keeps arriving, a run of any other never reaches
 * the head of the line and ends on its own wait limit. After this long its entry takes the highest
 * priority, so it stands behind the runs that waited longer than it and ahead of everyone who came
 * later, whatever their project. The entry itself is rewritten, because every DevKit installed on the
 * node orders the line by what the file says: a rule kept in one version's code would give two
 * versions two different heads of one line.
 */
export const RUN_WAITER_AGING_SECONDS = 1_800;
/** The priority an aged waiter takes: the highest a node can name (`run-priorities.json`). */
export const RUN_WAITER_AGED_PRIORITY = 100;

/**
 * The line as it is admitted from, with every waiter that has aged raised in the file. Called under
 * the admission lock by the admission that reads the line.
 */
export async function ageRunWaiters(
  stateRoot: string,
  probe: ProcessInstanceProbe & { now?: () => Date } = {},
): Promise<RunWaiter[]> {
  const now = (probe.now ?? (() => new Date()))().getTime();
  const alive = await living(await readQueue(stateRoot), probe);
  const aged = alive.map((waiter) =>
    waiter.priority < RUN_WAITER_AGED_PRIORITY &&
    now - Date.parse(waiter.waitingSince) >= RUN_WAITER_AGING_SECONDS * 1_000
      ? { ...waiter, priority: RUN_WAITER_AGED_PRIORITY }
      : waiter,
  );
  if (aged.some((waiter, index) => waiter !== alive[index]))
    await writeQueue(stateRoot, aged);
  return orderRunWaiters(aged);
}

/** Stand in line: written under the admission lock, dead entries removed in the same step. */
export async function enterRunQueue(
  input: {
    stateRoot: string;
    label: string;
    waitSeconds: number;
    budget?: z.input<typeof RunBudgetSchema>;
    workload?: { unit: z.input<typeof RunScopeUnitSchema>; manager: 'user' | 'system' };
    project?: string | null;
    priority?: number;
    launchedBy?: WorkOwner | null;
    kind?: RunProgressKind | null;
    task?: string | null;
    /** Who started the run, when the caller resolved it; the proven launcher otherwise. */
    initiator?: RunInitiator | null;
    pid?: number;
    now?: () => Date;
    signal?: AbortSignal;
  } & ProcessInstanceProbe,
): Promise<{ waitId: string; leave: () => Promise<void> }> {
  const pid = input.pid ?? process.pid;
  const identity = await observeAdmissionProcess(pid, input);
  if (!identity)
    throw new RunWorkloadError(
      'run-waiter-unverifiable',
      'process lifetime is unavailable',
    );
  const waiter = RunWaiterSchema.parse({
    waitId: randomUUID(),
    pid,
    label: input.label,
    waitingSince: (input.now ?? (() => new Date()))().toISOString(),
    waitSeconds: Math.max(1, Math.round(input.waitSeconds)),
    process: identity,
    ...(input.budget ? { budget: input.budget } : {}),
    project: input.project ?? null,
    priority: input.priority ?? 0,
  });
  await withAdmissionLock(input, async () => {
    const existing = await readQueue(input.stateRoot);
    const alive = await living(existing, input);
    const aliveIds = new Set(alive.map((entry) => entry.waitId));
    for (const entry of existing) {
      if (!aliveIds.has(entry.waitId))
        await removeRunWaiterMeta(input.stateRoot, entry.waitId);
    }
    const origin = {
      task: input.task ?? null,
      initiator:
        input.initiator === undefined
          ? runInitiatorOf(input.launchedBy, {})
          : input.initiator,
    };
    await writeRunWaiterMeta(input.stateRoot, waiter.waitId, {
      ...(input.workload ? { scope: input.workload } : {}),
      ...(input.launchedBy ? { launchedBy: input.launchedBy } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(origin.task === null && origin.initiator === null ? {} : { origin }),
    });
    await writeQueue(input.stateRoot, [...alive, waiter]);
  });
  return {
    waitId: waiter.waitId,
    leave: () => leaveRunQueue({ stateRoot: input.stateRoot, waitId: waiter.waitId }),
  };
}

/** Leave the line. Idempotent: an entry removed twice is removed once. */
export async function leaveRunQueue(input: {
  stateRoot: string;
  waitId: string;
}): Promise<void> {
  await withAdmissionLock(input, async () => {
    const waiters = await readQueue(input.stateRoot);
    if (waiters.some((waiter) => waiter.waitId === input.waitId)) {
      await writeQueue(
        input.stateRoot,
        waiters.filter((waiter) => waiter.waitId !== input.waitId),
      );
    }
    await removeRunWaiterMeta(input.stateRoot, input.waitId);
  });
}
