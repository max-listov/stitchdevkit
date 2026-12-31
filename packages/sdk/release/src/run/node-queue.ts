import { WorkOwnerSchema } from 'stitchkit/service-host/work';
import { z } from 'zod';
import { ActorSchema } from '../../../src/actor.ts';
import { RunProgressKindSchema } from '../../../src/run-progress-contract.ts';
import { OutOfTurnGrantSchema } from '../../../src/run-times.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import {
  type MachineMeters,
  type MachineState,
  MachineStateSchema,
  NodeCompressorSchema,
  readMachineLimits,
  shownCompressor,
  shownMachineState,
  startsNobody,
} from '../node/machine-overload.ts';
import { deliveryLimitMs, resolveNodeQueueState } from '../node/run-policy.ts';
import { readNodeSettings } from '../node/settings/node-settings.ts';
import {
  admissionProcessIsHeld,
  type ProcessInstanceProbe,
} from './admission-process.ts';
import { readRunLine } from './admission-queue.ts';
import { readRunAdmissions } from './admission-registry.ts';
import { describeDeliveryTurns, NodeQueueDeliverySchema } from './delivery-turn.ts';
import { passedUntil } from './memory-turn.ts';
import { probeRunHolderLease } from './queue-lease.ts';
import { type RunBatch, RunBatchSchema, readRunBatches } from './run-batch.ts';
import { readRunCwd } from './run-cwd.ts';
import {
  describedRow,
  MoreRunTasksSchema,
  type RunDescription,
  RunStepNamesSchema,
  readRunDescription,
} from './run-description.ts';
import { type RunExpected, readLineExpected, readRunExpected } from './run-expected.ts';
import {
  findBusyResource,
  NodeQueueWaitingForResourceSchema,
  probeBusyExternalResources,
  RunResourceNameSchema,
  readAllRunNeeds,
} from './run-needs.ts';
import { readRunNumber } from './run-number.ts';
import {
  RunInitiatorSchema,
  type RunOrigin,
  RunTaskSchema,
  readRunOrigin,
} from './run-origin.ts';
import { readUsedWords, wordOfHolder } from './run-out-of-turn.ts';
import {
  readRunLauncherRecord,
  readRunPlaceRecord,
  readRunWaiterMeta,
} from './run-place-record.ts';
import {
  activeRunRaises,
  RunRaiseSchema,
  type RunRaises,
  raiseCovering,
  raiseOf,
  readRunRaises,
} from './run-raises.ts';
import { estimateRunWaits } from './run-wait-estimate.ts';
import { readShortPlace } from './short-place.ts';

/** What a run said it is for and will do, beside its first `task`. */
const DESCRIBED_RUN = {
  /** The tasks after `task` when one run is for several, omitted when there are none. */
  moreTasks: MoreRunTasksSchema.optional(),
  /** What it does, by the names of its steps in their order, omitted when it named none. */
  steps: RunStepNamesSchema.optional(),
  /** How many steps follow those, omitted when `steps` has them all. */
  moreSteps: z.int().positive().optional(),
};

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
  /** Working directory (checkout root) the run was started in, or `null` when unrecorded. */
  cwd: z.string().min(1).max(4096).nullable().optional(),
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
  /** The raise it was given the place by, or `null` for a place given in the ordinary order. */
  raised: RunRaiseSchema.nullable(),
  /** The word it started out of turn by, or `null`; such a run may stand above `concurrentRuns`. */
  outOfTurn: OutOfTurnGrantSchema.nullable(),
  /** It has the place kept for short runs, beside `concurrentRuns` ordinary ones. */
  shortPlace: z.boolean(),
  /** It has the place of the resource it `needs` and no ordinary one, omitted when it has not. */
  resourcePlace: z.literal(true).optional(),
  /** How long such a run usually takes, by the node's history; `null` when too few are known. */
  usualMs: z.int().min(0).nullable(),
  /** Exclusive shared resources declared with `--needs`, omitted when none. */
  needs: z.array(RunResourceNameSchema).min(1).optional(),
  ...DESCRIBED_RUN,
});
export type NodeQueueHolder = z.infer<typeof NodeQueueHolderSchema>;

/** A run standing in the node's line, at the place it will be admitted in. */
export const NodeQueueWaiterSchema = z.strictObject({
  /**
   * The number the run will have in its place and in the history, by which `readNodeRunChanges` tells of it.
   * `null` for one that an earlier DevKit put in the line, or that the history does not keep.
   */
  id: z.uuid().nullable(),
  /** Its id in the line, by which it is raised (`node-run-queue raise --run <waitId>`). */
  waitId: z.uuid(),
  /** 1 is the run the next free place goes to. */
  position: z.int().positive(),
  label: z.string().min(1),
  pid: z.int().positive(),
  project: z.string().min(1).nullable(),
  /** Working directory (checkout root) the waiting run was started in, or `null` when unrecorded. */
  cwd: z.string().min(1).max(4096).nullable().optional(),
  priority: z.int().min(0),
  waitingSince: UtcInstantSchema,
  /** How long it waits before it gives up; it grows while the run stands behind raised ones. */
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
  /** The raise that put it before the ordinary order, or `null`. */
  raised: RunRaiseSchema.nullable(),
  /** Known to be short: it goes before the long runs, and may take a place kept for short ones. */
  short: z.boolean(),
  /** It takes the place of the resource it `needs` and waits for no ordinary one, omitted when it does not. */
  resourcePlace: z.literal(true).optional(),
  /** Why it goes as a long one; `null` for a short one, or when nobody asked (`earlierDevkit`). */
  whyLong: z.string().min(1).nullable(),
  /**
   * The memory it needs, and since when that is not free: runs that fit go before it `until` then, and nobody
   * after that. Omitted when it was not refused for memory.
   */
  waitsForMemory: z
    .strictObject({
      bytes: z.int().positive(),
      since: UtcInstantSchema,
      until: UtcInstantSchema,
    })
    .optional(),
  /** How long such a run usually takes, by the node's history; `null` when too few are known. */
  usualMs: z.int().min(0).nullable(),
  /** About how long it still waits when every run takes its usual time; `null` when that is not known. */
  expectedWaitMs: z.int().min(0).nullable(),
  /**
   * It waits by the rules of an earlier DevKit, usually the one its project installs: nothing is known
   * of its length, and no place kept for short runs is given to it.
   */
  earlierDevkit: z.boolean(),
  /** Exclusive shared resources declared with `--needs`, omitted when none. */
  needs: z.array(RunResourceNameSchema).min(1).optional(),
  /** Shared resource this waiter is waiting for and who currently holds it, omitted when free. */
  waitingForResource: NodeQueueWaitingForResourceSchema.optional(),
  /** The deliveries it names (`--delivery`), by id, omitted when none. */
  deliveries: z.array(z.uuid()).min(1).optional(),
  /** The open delivery it goes before the others for, omitted when there is none. */
  goesFirstFor: NodeQueueDeliverySchema.optional(),
  /**
   * The delivery whose run passed it or stands before it though it came later, and from when this run goes
   * before the next one of it; omitted when none did.
   */
  behindDelivery: NodeQueueDeliverySchema.extend({ until: UtcInstantSchema }).optional(),
  ...DESCRIBED_RUN,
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
    /** How many places beside those are kept for short runs. */
    shortPlaces: z.int().min(0),
    holders: z.array(NodeQueueHolderSchema),
    waiters: z.array(NodeQueueWaiterSchema),
    /** What is raised now, a project none of whose runs wait included. */
    raises: z.array(RunRaiseSchema),
    /**
     * Why no run that waits starts beside another one now, or what of the machine could not be measured;
     * omitted when the machine has room, and when nobody waits.
     */
    machine: MachineStateSchema.optional(),
    /**
     * How much of the room for compressed memory is taken, whether anybody waits or not: at its end macOS stops.
     * Omitted by an earlier DevKit.
     */
    compressor: NodeCompressorSchema.optional(),
    /** The repositories whose runs only one session starts (`devkit batch`). Omitted by an earlier DevKit. */
    batches: z.array(RunBatchSchema).optional(),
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
  input: ProcessInstanceProbe & { now?: () => Date; machine?: MachineMeters },
): Promise<NodeQueueSnapshot> {
  const stateRoot = node.stateRoot;
  let shortPlaces: number;
  let resourceLocks: Readonly<Record<string, string>>;
  let limitMs: number;
  let machineLimits: ReturnType<typeof readMachineLimits>;
  try {
    machineLimits = readMachineLimits(node.policyDirectory);
    limitMs = deliveryLimitMs(node.policyDirectory);
    shortPlaces = readNodeSettings(node.policyDirectory, (all) => all['short-places']);
    resourceLocks = readNodeSettings(
      node.policyDirectory,
      (all) => all['resource-locks'],
    );
  } catch (error) {
    return queueUnavailable(observedAt, 'policy-unreadable', error);
  }
  let registry: Awaited<ReturnType<typeof readRunAdmissions>>;
  try {
    registry = await readRunAdmissions(stateRoot);
  } catch (error) {
    return queueUnavailable(observedAt, 'registry-unreadable', error);
  }
  let waiters: Awaited<ReturnType<typeof readRunLine>>['line'];
  let standing: Awaited<ReturnType<typeof readRunLine>>['standing'];
  let raises: RunRaises;
  let batches: RunBatch[];
  let used: Awaited<ReturnType<typeof readUsedWords>>;
  let inShortPlace: string[];
  let expected: ReadonlyMap<string, RunExpected>;
  try {
    ({ line: waiters, standing } = await readRunLine(stateRoot, {
      ...input,
      deliveryLimitMs: limitMs,
    }));
    raises = await readRunRaises(stateRoot);
    used = await readUsedWords(stateRoot);
    inShortPlace = await readShortPlace(stateRoot);
    expected = await readLineExpected(stateRoot, waiters);
    batches = await readRunBatches(stateRoot);
  } catch (error) {
    return queueUnavailable(observedAt, 'queue-unreadable', error);
  }
  const active = activeRunRaises(raises, new Date(observedAt));
  const holders: NodeQueueHolder[] = [];
  for (const entry of registry.admissions) {
    const leaseState = await probeRunHolderLease(stateRoot, entry.admissionId);
    if (leaseState === 'released') continue;
    /* The kernel has said it. The process is asked where it has not, and on macOS each question starts a `ps`. */
    const isProven = leaseState === 'held' && input.probeOwner === undefined;
    if (!isProven && !(await admissionProcessIsHeld(entry, input))) continue;
    let place: Awaited<ReturnType<typeof readRunPlaceRecord>>;
    let launcher: Awaited<ReturnType<typeof readRunLauncherRecord>>;
    let cwd: string | null;
    let origin: RunOrigin;
    let described: RunDescription | null;
    let known: RunExpected | null;
    try {
      place = await readRunPlaceRecord(stateRoot, entry.admissionId);
      launcher = await readRunLauncherRecord(stateRoot, entry.admissionId);
      cwd = await readRunCwd(stateRoot, entry.admissionId);
      origin = await readRunOrigin(stateRoot, entry.admissionId);
      described = await readRunDescription(stateRoot, entry.admissionId);
      known = await readRunExpected(stateRoot, entry.admissionId);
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
      cwd,
      scope: place
        ? { unit: place.unit, manager: place.manager }
        : entry.workload
          ? { unit: entry.workload.unit, manager: entry.workload.manager }
          : null,
      launchedBy: launcher?.launchedBy ?? null,
      kind: launcher?.kind ?? null,
      ...origin,
      ...describedRow(described),
      raised: raiseOf(raises, entry.admissionId),
      outOfTurn: wordOfHolder(used, entry.admissionId),
      shortPlace: inShortPlace.includes(entry.admissionId),
      ...(known?.resourcePlace ? { resourcePlace: true } : {}),
      usualMs: known?.usualMs ?? null,
    });
  }
  let holderNeeds: Map<string, readonly string[]>;
  let waiterNeeds: Map<string, readonly string[]>;
  let externallyBusy: Set<string>;
  try {
    [holderNeeds, waiterNeeds] = await Promise.all([
      readAllRunNeeds(
        stateRoot,
        holders.map((holder) => holder.id),
      ),
      readAllRunNeeds(
        stateRoot,
        waiters.map((waiter) => waiter.waitId),
      ),
    ]);
    const referenced = new Set<string>();
    for (const list of waiterNeeds.values()) {
      for (const resource of list) referenced.add(resource);
    }
    externallyBusy = await probeBusyExternalResources({
      resources: referenced,
      resourceLocks,
    });
  } catch (error) {
    return queueUnavailable(observedAt, 'queue-unreadable', error);
  }
  for (const holder of holders) {
    const needs = holderNeeds.get(holder.id);
    if (needs && needs.length > 0) holder.needs = [...needs];
  }
  const lengths = waiters.map(({ waitId }) => ({
    short: expected.get(waitId)?.short ?? false,
    usualMs: expected.get(waitId)?.usualMs ?? null,
    resourcePlace: expected.get(waitId)?.resourcePlace ?? false,
  }));
  const waits = estimateRunWaits({
    concurrentRuns: node.concurrentRuns,
    shortPlaces,
    holders: holders
      .filter(({ resourcePlace }) => resourcePlace !== true)
      .map(({ usualMs, shortPlace, admittedAt }) => ({
        usualMs,
        shortPlace,
        elapsedMs: Math.max(0, Date.parse(observedAt) - Date.parse(admittedAt)),
      })),
    waiters: lengths,
  });
  const waitsForResource = (waitId: string) => {
    const needs = waiterNeeds.get(waitId);
    return needs && needs.length > 0
      ? findBusyResource({ needs, holders, holderNeeds, externallyBusy })
      : null;
  };
  let turns: Awaited<ReturnType<typeof describeDeliveryTurns>>;
  try {
    turns = await describeDeliveryTurns(stateRoot, {
      line: waiters,
      standing,
      waitsForResource: (waitId) => waitsForResource(waitId)?.resource ?? null,
      limitMs,
    });
  } catch (error) {
    return queueUnavailable(observedAt, 'queue-unreadable', error);
  }
  const compressor = await shownCompressor(stateRoot, input.machine);
  const machine: MachineState | null =
    waiters.length === 0
      ? null
      : await shownMachineState(stateRoot, machineLimits, {
          ...input.machine,
          compressor,
        });
  /* When the machine is less busy nobody knows, so no time is said while it holds the next run back. */
  const heldByMachine =
    machine?.status === 'overloaded' && (holders.length > 0 || startsNobody(compressor));
  const queueWaiters: NodeQueueWaiter[] = [];
  for (const [index, waiter] of waiters.entries()) {
    let meta: Awaited<ReturnType<typeof readRunWaiterMeta>>;
    let described: RunDescription | null;
    let cwd: string | null;
    let origin: RunOrigin;
    let id: string | null;
    try {
      id = await readRunNumber(stateRoot, waiter.waitId);
      meta = await readRunWaiterMeta(stateRoot, waiter.waitId);
      cwd = await readRunCwd(stateRoot, waiter.waitId);
      origin = await readRunOrigin(stateRoot, waiter.waitId);
      described = await readRunDescription(stateRoot, waiter.waitId);
    } catch (error) {
      return queueUnavailable(observedAt, 'queue-unreadable', error);
    }
    const needs = waiterNeeds.get(waiter.waitId);
    const waitingForResource = waitsForResource(waiter.waitId);
    const deliveries = expected.get(waiter.waitId)?.deliveries ?? [];
    const short = expected.get(waiter.waitId)?.shortOfMemory ?? null;
    queueWaiters.push({
      id,
      waitId: waiter.waitId,
      position: index + 1,
      label: waiter.label,
      pid: waiter.pid,
      project: waiter.project,
      cwd,
      priority: waiter.priority,
      waitingSince: waiter.waitingSince,
      waitSeconds: waiter.waitSeconds,
      scope: meta?.scope ? { unit: meta.scope.unit, manager: meta.scope.manager } : null,
      launchedBy: meta?.launchedBy ?? null,
      kind: meta?.kind ?? null,
      ...origin,
      ...describedRow(described),
      raised: raiseCovering(active, waiter),
      short: lengths[index]?.short ?? false,
      ...(lengths[index]?.resourcePlace ? { resourcePlace: true } : {}),
      usualMs: lengths[index]?.usualMs ?? null,
      expectedWaitMs: heldByMachine || short !== null ? null : (waits[index] ?? null),
      ...(short === null
        ? {}
        : {
            waitsForMemory: {
              ...short,
              until: passedUntil(waiter, short.since, standing).toISOString(),
            },
          }),
      whyLong: expected.get(waiter.waitId)?.whyLong ?? null,
      earlierDevkit: !expected.has(waiter.waitId),
      ...(needs && needs.length > 0 ? { needs: [...needs] } : {}),
      ...(waitingForResource === null ? {} : { waitingForResource }),
      ...(deliveries.length > 0 ? { deliveries } : {}),
      ...turns.get(waiter.waitId),
    });
  }
  return NodeQueueSnapshotSchema.parse({
    status: 'ok',
    observedAt,
    concurrentRuns: node.concurrentRuns,
    shortPlaces,
    holders,
    waiters: queueWaiters,
    raises: active,
    ...(machine === null ? {} : { machine }),
    compressor,
    batches,
  });
}
