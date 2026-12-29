import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { ProcessInstanceSchema } from 'stitchkit/process';
import type { WorkOwner } from 'stitchkit/service-host/work';
import { z } from 'zod';
import type { Actor } from '../../../src/actor.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import type { RunProgressKind } from '../../../src/run-progress-contract.ts';
import type { OutOfTurnWord } from '../../../src/run-times.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { withAdmissionLock } from './admission-lock.ts';
import {
  admissionProcessIsHeld,
  observeAdmissionProcess,
  type ProcessInstanceProbe,
} from './admission-process.ts';
import {
  type DeliveryStanding,
  type DeliveryTurn,
  deliveriesFirst,
  readDeliveryStanding,
  readDeliveryTurn,
  withNextFirst,
  withOwnPriority,
  writeDeliveryTurn,
} from './delivery-turn.ts';
import { RunBudgetSchema } from './envelope-contract.ts';
import { recordRunArrival } from './queue-arrivals.ts';
import {
  acquireRunWaiterLease,
  probeRunWaiterLease,
  removeRunWaiterLease,
} from './queue-lease.ts';
import { type RunDescription, readRunDescription } from './run-description.ts';
import { NOTHING_EXPECTED, type RunExpected, readLineExpected } from './run-expected.ts';
import { hasAged, orderRunWaiters } from './run-line-order.ts';
import {
  hasRunOrigin,
  type RunInitiator,
  type RunOrigin,
  runInitiatorOf,
} from './run-origin.ts';
import { removeRunWaiterMeta, writeRunWaiterMeta } from './run-place-record.ts';
import {
  type RunRaises,
  raisedByWord,
  readRunRaises,
  settleRunRaises,
  writeRunRaises,
} from './run-raises.ts';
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
 * (`orderRunWaiters`, `run-line-order.ts`), and a run that is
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
  /** The node's priority for that project (the setting `priorities`); 0 when it names none. */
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

/** The line with the priority each run has; the file names the highest for the one a delivery made next. */
async function readQueue(stateRoot: string): Promise<RunWaiter[]> {
  return withOwnPriority(
    await readWrittenQueue(stateRoot),
    await readDeliveryTurn(stateRoot),
  );
}

async function readWrittenQueue(stateRoot: string): Promise<RunWaiter[]> {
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
        waiters: withNextFirst(waiters, await readDeliveryTurn(stateRoot)),
      }),
      null,
      2,
    )}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

/** Teardown wait budget when removing our own waiter entry from `run-queue.json`. */
const LEAVE_QUEUE_LOCK_WAIT_MS = 30_000;

/** Pre-probed waiter liveness collected outside the `run-admissions` lock, keyed by `waitId:pid:startId`. */
type PreProbedWaiters = ReadonlyMap<string, boolean>;

function waiterProbeKey(waiter: Pick<RunWaiter, 'waitId' | 'pid' | 'process'>): string {
  return `${waiter.waitId}:${waiter.pid}:${waiter.process.startId}`;
}

async function isWaiterAlive(
  waiter: RunWaiter,
  probe: ProcessInstanceProbe,
  stateRoot?: string,
  preProbed?: PreProbedWaiters,
): Promise<boolean> {
  if (stateRoot !== undefined && probe.probeOwner === undefined) {
    const leaseState = await probeRunWaiterLease(stateRoot, waiter.waitId);
    if (leaseState === 'held') return true;
    if (leaseState === 'released') return false;
  }
  const cached = preProbed?.get(waiterProbeKey(waiter));
  if (cached !== undefined) return cached;
  return admissionProcessIsHeld(waiter, probe);
}

async function living(
  waiters: readonly RunWaiter[],
  probe: ProcessInstanceProbe,
  stateRoot?: string,
  preProbed?: PreProbedWaiters,
): Promise<RunWaiter[]> {
  const results = await Promise.all(
    waiters.map(async (waiter) => ({
      waiter,
      alive: await isWaiterAlive(waiter, probe, stateRoot, preProbed),
    })),
  );
  return results.filter((entry) => entry.alive).map((entry) => entry.waiter);
}

/**
 * Snapshot and probe existing queue waiters outside the `run-admissions` lock so process checks
 * (such as `ps` on macOS for older waiters without a kernel lease) never extend exclusive lock
 * hold times.
 */
export async function preProbeQueueWaiters(
  stateRoot: string,
  probe: ProcessInstanceProbe = {},
): Promise<PreProbedWaiters> {
  if (probe.probeOwner !== undefined) return new Map();
  let waiters: RunWaiter[];
  try {
    waiters = await readQueue(stateRoot);
  } catch {
    // tolerates: any malformed or transient queue file is still judged fail-closed inside the admission lock.
    return new Map();
  }
  const entries = await Promise.all(
    waiters.map(async (waiter): Promise<[string, boolean] | null> => {
      const leaseState = await probeRunWaiterLease(stateRoot, waiter.waitId);
      if (leaseState === 'held') return [waiterProbeKey(waiter), true];
      if (leaseState === 'released') return [waiterProbeKey(waiter), false];
      const alive = await admissionProcessIsHeld(waiter, probe);
      return [waiterProbeKey(waiter), alive];
    }),
  );
  return new Map(entries.filter((entry): entry is [string, boolean] => entry !== null));
}

/**
 * The runs waiting for a place now, in the order they get it, without changing the files: a waiter
 * whose process is gone is not in line, whether or not anyone has removed its entry yet, and a raise
 * whose time is over (`run-raises.ts`) puts nobody first, whether or not anyone has written that.
 */
export async function readRunWaiters(
  stateRoot: string,
  probe: ProcessInstanceProbe & {
    now?: () => Date;
    /** How long the others let a delivery go first (the setting `delivery-wait-limit`). */
    deliveryLimitMs?: number;
  } = {},
): Promise<RunWaiter[]> {
  return (await readRunLine(stateRoot, probe)).line;
}

/** The same line with what put the runs of deliveries first in it. */
export async function readRunLine(
  stateRoot: string,
  probe: NonNullable<Parameters<typeof readRunWaiters>[1]>,
): Promise<{ line: RunWaiter[]; standing: DeliveryStanding | null }> {
  const waiters = await living(await readQueue(stateRoot), probe, stateRoot);
  const now = (probe.now ?? (() => new Date()))();
  const { waiters: settled } = settleRunRaises({
    waiters,
    raises: await readRunRaises(stateRoot),
    now,
  });
  const expected = await readLineExpected(stateRoot, settled);
  const standing = await readDeliveryStanding(stateRoot, {
    line: settled,
    expected,
    turn: await readDeliveryTurn(stateRoot),
    now,
    ...(probe.deliveryLimitMs === undefined ? {} : { limitMs: probe.deliveryLimitMs }),
  });
  return {
    line: deliveriesFirst(orderRunWaiters(settled, { expected, now }), standing),
    standing,
  };
}

/** The priority an aged waiter takes: the highest a node can name (the setting `priorities`). */
const RUN_WAITER_AGED_PRIORITY = 100;

/**
 * The line as it is admitted from: the raises that hold now are in it and the ended ones are not
 * (`settleRunRaises`), and every waiter that has aged takes the priority of its age. Called under the
 * admission lock by the admission that reads the line; what changed is written, because the older
 * versions on the node read only the file.
 */
export async function settleRunLine(
  stateRoot: string,
  probe: ProcessInstanceProbe & {
    now?: () => Date;
    preProbed?: PreProbedWaiters;
    /** The admissions alive now, so a mark of a holder that is gone goes with it. */
    holders?: ReadonlySet<string>;
    deliveryLimitMs?: number;
  } = {},
): Promise<{
  line: RunWaiter[];
  raises: RunRaises;
  expected: ReadonlyMap<string, RunExpected>;
  turn: DeliveryTurn;
  standing: DeliveryStanding | null;
}> {
  const now = (probe.now ?? (() => new Date()))();
  const alive = await living(
    await readQueue(stateRoot),
    probe,
    stateRoot,
    probe.preProbed,
  );
  const settled = settleRunRaises({
    waiters: alive,
    raises: await readRunRaises(stateRoot),
    now,
    ...(probe.holders === undefined ? {} : { holders: probe.holders }),
  });
  const line = settled.waiters.map((waiter) =>
    waiter.priority < RUN_WAITER_AGED_PRIORITY && hasAged(waiter, now)
      ? { ...waiter, priority: RUN_WAITER_AGED_PRIORITY }
      : waiter,
  );
  await writeSettled(stateRoot, settled);
  if (line.some((waiter, index) => waiter !== alive[index]))
    await writeQueue(stateRoot, line);
  const expected = await readLineExpected(stateRoot, line);
  const turn = await readDeliveryTurn(stateRoot);
  const standing = await readDeliveryStanding(stateRoot, {
    line,
    expected,
    turn,
    now,
    ...(probe.deliveryLimitMs === undefined ? {} : { limitMs: probe.deliveryLimitMs }),
  });
  return {
    line: deliveriesFirst(orderRunWaiters(line, { expected, now }), standing),
    raises: settled.raises,
    expected,
    turn,
    standing,
  };
}

/** Keep whose turn it is, and let the line say who is next. Called under the admission lock. */
export async function keepDeliveryTurn(
  stateRoot: string,
  line: readonly RunWaiter[],
  before: DeliveryTurn,
  after: DeliveryTurn,
): Promise<DeliveryTurn> {
  if (Bun.deepEquals(before, after)) return after;
  await writeDeliveryTurn(stateRoot, after);
  if (!Bun.deepEquals(before.next, after.next)) await writeQueue(stateRoot, line);
  return after;
}

/** The raises first: a queue whose raised priorities nobody explains would keep them for good. */
async function writeSettled(
  stateRoot: string,
  settled: { raises: RunRaises; changed: boolean },
): Promise<void> {
  if (settled.changed) await writeRunRaises(stateRoot, settled.raises);
}

/** Work on the line under the admission lock: the runs that wait now, without those whose process is gone. */
export async function withRunLine<T>(
  input: {
    stateRoot: string;
    signal?: AbortSignal;
    waitMs?: number;
  } & ProcessInstanceProbe,
  act: (alive: RunWaiter[]) => Promise<T>,
): Promise<T> {
  const preProbed = await preProbeQueueWaiters(input.stateRoot, input);
  return withAdmissionLock(input, async () =>
    act(
      await living(await readQueue(input.stateRoot), input, input.stateRoot, preProbed),
    ),
  );
}

/**
 * Change the raises of the node under the admission lock and let the line follow at once, so a run
 * that was last is first for the next place whatever version asks for it.
 */
export async function changeRunRaises(
  input: {
    stateRoot: string;
    now: () => Date;
    signal?: AbortSignal;
    waitMs?: number;
  } & ProcessInstanceProbe,
  change: (waiters: readonly RunWaiter[], raises: RunRaises) => RunRaises,
): Promise<{ line: RunWaiter[]; raises: RunRaises }> {
  return withRunLine(input, async (alive) => {
    const now = input.now();
    const expected = await readLineExpected(input.stateRoot, alive);
    const settled = settleRunRaises({
      waiters: alive,
      raises: change(
        orderRunWaiters(alive, { expected, now }),
        await readRunRaises(input.stateRoot),
      ),
      now,
    });
    await mkdirExactMode(input.stateRoot, { mode: 0o750, recursive: true });
    await writeRunRaises(input.stateRoot, settled.raises);
    await writeQueue(input.stateRoot, settled.waiters);
    return {
      line: orderRunWaiters(settled.waiters, { expected, now }),
      raises: settled.raises,
    };
  });
}

/** A run's own entry in the line, from the first refusal it outlasts to the end of its wait. */
export interface RunLineEntry {
  waitId: string;
  /** Out of the line, with what was said of the run while it stood there. */
  leave: () => Promise<RunDescription | null>;
  /** Say in the entry how long the run waits now, when a raise of others made its wait longer. */
  extend: (waitSeconds: number) => Promise<void>;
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
    /** Working directory (checkout root) the waiting run was started in (`run-cwd/v1`). */
    cwd?: string | null;
    priority?: number;
    launchedBy?: WorkOwner | null;
    kind?: RunProgressKind | null;
    task?: string | null;
    /** Who started the run, when the caller resolved it; the proven launcher otherwise. */
    initiator?: RunInitiator | null;
    /** Structured actor resolved via `resolveActorAsync()` (`run-actor/v1`). */
    actor?: Actor | null;
    /** The word it asks to start out of turn by: it is raised by that word for as long as it waits. */
    outOfTurn?: OutOfTurnWord;
    /** What the node knows of its length, by which it stands in the line. */
    expected?: Omit<RunExpected, 'passed'>;
    /** Shared resources the run declares with `--needs`, stored beside the waiter entry. */
    needs?: readonly string[];
    /** What it is for and will do, for a run that takes it from `leave` when it starts. */
    description?: RunDescription;
    pid?: number;
    now?: () => Date;
    signal?: AbortSignal;
    waitMs?: number;
  } & ProcessInstanceProbe,
): Promise<RunLineEntry> {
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
  const preProbed = await preProbeQueueWaiters(input.stateRoot, input);
  /* Hold an O_CLOEXEC kernel lease only when registering this process itself (not synthetic test PIDs). */
  const releaseWaiterLease =
    input.pid === undefined && input.probeOwner === undefined
      ? await acquireRunWaiterLease(input.stateRoot, waiter.waitId)
      : null;
  try {
    await withAdmissionLock(input, async () => {
      const existing = await readQueue(input.stateRoot);
      const alive = await living(existing, input, input.stateRoot, preProbed);
      const aliveIds = new Set(alive.map((entry) => entry.waitId));
      for (const entry of existing) {
        if (!aliveIds.has(entry.waitId)) {
          await removeRunWaiterMeta(input.stateRoot, entry.waitId);
          await removeRunWaiterLease(input.stateRoot, entry.waitId);
        }
      }
      const origin: RunOrigin = {
        task: input.task ?? null,
        initiator:
          input.initiator === undefined
            ? runInitiatorOf(input.launchedBy, {})
            : input.initiator,
        actor: input.actor ?? null,
      };
      await writeRunWaiterMeta(input.stateRoot, waiter.waitId, {
        ...(input.workload ? { scope: input.workload } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.launchedBy ? { launchedBy: input.launchedBy } : {}),
        ...(input.kind ? { kind: input.kind } : {}),
        ...(hasRunOrigin(origin) ? { origin } : {}),
        expected: { ...NOTHING_EXPECTED, ...input.expected },
        ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
        ...(input.description ? { description: input.description } : {}),
      });
      const raises = await readRunRaises(input.stateRoot);
      const settled = settleRunRaises({
        waiters: [...alive, waiter],
        raises: input.outOfTurn
          ? raisedByWord(raises, waiter, input.outOfTurn, input.actor ?? null)
          : raises,
        now: (input.now ?? (() => new Date()))(),
      });
      await writeSettled(input.stateRoot, settled);
      await writeQueue(input.stateRoot, settled.waiters);
      await recordRunArrival(input.stateRoot, {
        type: 'queued',
        token: waiter.waitId,
        occurredAt: waiter.waitingSince,
        label: waiter.label,
        pid: waiter.pid,
        kind: input.kind ?? null,
        memoryMb: null,
      });
    });
  } catch (error) {
    await releaseWaiterLease?.();
    throw error;
  }
  return {
    waitId: waiter.waitId,
    extend: (waitSeconds) =>
      withAdmissionLock({ stateRoot: input.stateRoot }, async () => {
        const waiters = await readQueue(input.stateRoot);
        await writeQueue(
          input.stateRoot,
          waiters.map((entry) =>
            entry.waitId === waiter.waitId ? { ...entry, waitSeconds } : entry,
          ),
        );
      }),
    leave: async () => {
      try {
        return await leaveRunQueue({
          stateRoot: input.stateRoot,
          waitId: waiter.waitId,
          waitMs: LEAVE_QUEUE_LOCK_WAIT_MS,
        });
      } finally {
        await releaseWaiterLease?.();
      }
    },
  };
}

/** Leave the line. Idempotent: an entry removed twice is removed once. */
async function leaveRunQueue(input: {
  stateRoot: string;
  waitId: string;
  waitMs?: number;
}): Promise<RunDescription | null> {
  return await withAdmissionLock(
    {
      stateRoot: input.stateRoot,
      waitMs: input.waitMs ?? LEAVE_QUEUE_LOCK_WAIT_MS,
    },
    async () => {
      const waiters = await readQueue(input.stateRoot);
      if (waiters.some((waiter) => waiter.waitId === input.waitId)) {
        await writeQueue(
          input.stateRoot,
          waiters.filter((waiter) => waiter.waitId !== input.waitId),
        );
      }
      const description = await readRunDescription(input.stateRoot, input.waitId);
      await removeRunWaiterMeta(input.stateRoot, input.waitId);
      await removeRunWaiterLease(input.stateRoot, input.waitId);
      return description;
    },
  );
}
