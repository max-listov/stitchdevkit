import { WorkOwnerSchema } from 'stitchkit/service-host/work';
import { z } from 'zod';
import { ActorSchema } from '../../../src/actor.ts';
import { RunProgressKindSchema } from '../../../src/run-progress-contract.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { resolveNodeQueueState } from '../node/run-policy.ts';
import { readRunAdmissions } from './admission.ts';
import {
  admissionProcessIsHeld,
  type ProcessInstanceProbe,
} from './admission-process.ts';
import { readRunWaiters } from './admission-queue.ts';
import { probeRunHolderLease } from './queue-lease.ts';
import {
  RunInitiatorSchema,
  type RunOrigin,
  RunTaskSchema,
  readRunOrigin,
} from './run-origin.ts';
import {
  readRunLauncherRecord,
  readRunPlaceRecord,
  readRunWaiterMeta,
} from './run-place-record.ts';

/** A run that holds one of the node's places now. */
export const NodeQueueHolderSchema = z.strictObject({
  /** The admission identifier of this held place, shared with `run-progress/v1` records. */
  id: z.uuid(),
  label: z.string().min(1),
  pid: z.int().positive(),
  admittedAt: UtcInstantSchema,
  /** The memory the place gave it, in MiB, when the node declares a budget. */
  memoryMb: z.int().positive().nullable(),
  /** The project the place was given for; `null` when none was named or the place records none. */
  project: z.string().min(1).nullable(),
  /**
   * The scope the run's processes live in, which is where an observer finds its load: the process
   * holding the place is outside it. `null` for a place taken outside a bounded envelope or by a
   * DevKit that records no scope.
   */
  scope: z
    .strictObject({ unit: z.string().min(1), manager: z.enum(['user', 'system']) })
    .nullable(),
  /** Boundary-verified launcher (`WorkOwner`) of the run, or `null` when not proven. */
  launchedBy: WorkOwnerSchema.nullable(),
  /** Typed workload kind (`gate`, `build`, `test`, `acceptance`, `verify`, `quality`, `release`), or `null` when undeclared. */
  kind: RunProgressKindSchema.nullable(),
  /** The task the run is for, as its caller named it; `null` when it named none. */
  task: RunTaskSchema.nullable(),
  /** The session that started the run and how far that is proven; `null` for a run from a bare shell. */
  initiator: RunInitiatorSchema.nullable(),
  /** Structured actor resolved via `resolveActorAsync()` (`run-actor/v1`), or `null` when absent. */
  actor: ActorSchema.nullable(),
});
export type NodeQueueHolder = z.infer<typeof NodeQueueHolderSchema>;

/** A run standing in the node's line, at the place it will be admitted in. */
export const NodeQueueWaiterSchema = z.strictObject({
  /** 1 is the run the next free place goes to. */
  position: z.int().positive(),
  label: z.string().min(1),
  pid: z.int().positive(),
  project: z.string().min(1).nullable(),
  priority: z.int().min(0),
  waitingSince: UtcInstantSchema,
  /** How long it waits before it gives up. */
  waitSeconds: z.int().positive(),
  /** The scope the waiter will run inside once admitted, or `null` when not yet chosen. */
  scope: z
    .strictObject({ unit: z.string().min(1), manager: z.enum(['user', 'system']) })
    .nullable(),
  /** Boundary-verified launcher (`WorkOwner`) of the waiter, or `null` when not proven. */
  launchedBy: WorkOwnerSchema.nullable(),
  /** Typed workload kind declared by the waiting run, or `null` when undeclared. */
  kind: RunProgressKindSchema.nullable(),
  task: RunTaskSchema.nullable(),
  initiator: RunInitiatorSchema.nullable(),
  /** Structured actor resolved via `resolveActorAsync()` (`run-actor/v1`), or `null` when absent. */
  actor: ActorSchema.nullable(),
});
export type NodeQueueWaiter = z.infer<typeof NodeQueueWaiterSchema>;

const NodeQueueUnavailableReasonSchema = z.enum([
  'policy-unreadable',
  'registry-unreadable',
  'queue-unreadable',
]);

/**
 * The node's line for its run places, as one answer: who holds a place, who waits and in which
 * order. A node that declares no run policy has no line (`unmanaged`); a file that could not be
 * read is `unavailable` with which one, never an empty line.
 */
export const NodeQueueSnapshotSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    observedAt: UtcInstantSchema,
    concurrentRuns: z.int().positive(),
    holders: z.array(NodeQueueHolderSchema),
    waiters: z.array(NodeQueueWaiterSchema),
  }),
  z.strictObject({ status: z.literal('unmanaged'), observedAt: UtcInstantSchema }),
  z.strictObject({
    status: z.literal('unavailable'),
    observedAt: UtcInstantSchema,
    reason: NodeQueueUnavailableReasonSchema,
    detail: z.string().min(1).optional(),
  }),
]);
export type NodeQueueSnapshot = z.infer<typeof NodeQueueSnapshotSchema>;

/** Read the node's line without changing it: a holder or waiter whose process is gone is not in it. */
export async function readNodeQueue(
  input: { profileFile?: string; now?: () => Date } & ProcessInstanceProbe = {},
): Promise<NodeQueueSnapshot> {
  const observedAt = (input.now ?? (() => new Date()))().toISOString();
  let node: Awaited<ReturnType<typeof resolveNodeQueueState>>;
  try {
    node = await resolveNodeQueueState(input.profileFile);
  } catch (error) {
    return queueUnavailable(observedAt, 'policy-unreadable', error);
  }
  if (node === null)
    return NodeQueueSnapshotSchema.parse({ status: 'unmanaged', observedAt });
  return readResolvedNodeQueue(node, observedAt, input);
}

function queueUnavailable(
  observedAt: string,
  reason: z.infer<typeof NodeQueueUnavailableReasonSchema>,
  error: unknown,
): NodeQueueSnapshot {
  const detail = error instanceof Error ? error.message : String(error);
  return NodeQueueSnapshotSchema.parse({
    status: 'unavailable',
    observedAt,
    reason,
    ...(detail ? { detail } : {}),
  });
}

/** Read the same resolved queue whose arrivals an observer inspected. */
export async function readResolvedNodeQueue(
  node: NonNullable<Awaited<ReturnType<typeof resolveNodeQueueState>>>,
  observedAt: string,
  input: ProcessInstanceProbe & { now?: () => Date },
): Promise<NodeQueueSnapshot> {
  const stateRoot = node.stateRoot;
  let registry: Awaited<ReturnType<typeof readRunAdmissions>>;
  try {
    registry = await readRunAdmissions(stateRoot);
  } catch (error) {
    return queueUnavailable(observedAt, 'registry-unreadable', error);
  }
  let waiters: Awaited<ReturnType<typeof readRunWaiters>>;
  try {
    waiters = await readRunWaiters(stateRoot, input);
  } catch (error) {
    return queueUnavailable(observedAt, 'queue-unreadable', error);
  }
  const holders: NodeQueueHolder[] = [];
  for (const entry of registry.admissions) {
    const leaseState = await probeRunHolderLease(stateRoot, entry.admissionId);
    if (leaseState === 'released') continue;
    if (!(await admissionProcessIsHeld(entry, input))) continue;
    let place: Awaited<ReturnType<typeof readRunPlaceRecord>>;
    let launcher: Awaited<ReturnType<typeof readRunLauncherRecord>>;
    let origin: RunOrigin;
    try {
      place = await readRunPlaceRecord(stateRoot, entry.admissionId);
      launcher = await readRunLauncherRecord(stateRoot, entry.admissionId);
      origin = await readRunOrigin(stateRoot, entry.admissionId);
    } catch (error) {
      return queueUnavailable(observedAt, 'registry-unreadable', error);
    }
    holders.push({
      id: entry.admissionId,
      label: entry.label,
      pid: entry.pid,
      admittedAt: entry.admittedAt,
      memoryMb: entry.budget?.memoryMb ?? null,
      project: place?.project ?? launcher?.project ?? null,
      scope: place
        ? { unit: place.unit, manager: place.manager }
        : entry.workload
          ? { unit: entry.workload.unit, manager: entry.workload.manager }
          : null,
      launchedBy: launcher?.launchedBy ?? null,
      kind: launcher?.kind ?? null,
      ...origin,
    });
  }
  const queueWaiters: NodeQueueWaiter[] = [];
  for (const [index, waiter] of waiters.entries()) {
    let meta: Awaited<ReturnType<typeof readRunWaiterMeta>>;
    let origin: RunOrigin;
    try {
      meta = await readRunWaiterMeta(stateRoot, waiter.waitId);
      origin = await readRunOrigin(stateRoot, waiter.waitId);
    } catch (error) {
      return queueUnavailable(observedAt, 'queue-unreadable', error);
    }
    queueWaiters.push({
      position: index + 1,
      label: waiter.label,
      pid: waiter.pid,
      project: waiter.project,
      priority: waiter.priority,
      waitingSince: waiter.waitingSince,
      waitSeconds: waiter.waitSeconds,
      scope: meta?.scope ? { unit: meta.scope.unit, manager: meta.scope.manager } : null,
      launchedBy: meta?.launchedBy ?? null,
      kind: meta?.kind ?? null,
      ...origin,
    });
  }
  return NodeQueueSnapshotSchema.parse({
    status: 'ok',
    observedAt,
    concurrentRuns: node.concurrentRuns,
    holders,
    waiters: queueWaiters,
  });
}
