import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { WorkOwner } from 'stitchkit/service-host/work';
import { z } from 'zod';
import type { Actor } from '../../../src/actor.ts';
import type { RunProgressKind } from '../../../src/run-progress-contract.ts';
import type { OutOfTurnGrant } from '../../../src/run-times.ts';
import {
  measureRunCache,
  measureRunDisk,
  type RunCacheAccess,
  type RunDiskRequest,
  runDiskRefusal,
} from './admission-disk.ts';
import {
  admissionProbeKey,
  livingAdmissions,
  type StopRunPlaceScope,
} from './admission-liveness.ts';
import { withAdmissionLock } from './admission-lock.ts';
import type { RunMemoryRequest } from './admission-memory.ts';
import {
  admissionProcessIsHeld,
  observeAdmissionProcess,
  type ProcessInstanceProbe,
} from './admission-process.ts';
import {
  keepDeliveryTurn,
  preProbeQueueWaiters,
  settleRunLine,
} from './admission-queue.ts';
import { memoryBesideHolders, readyRuns, refusalInTurn } from './admission-refusal.ts';
import {
  type RunAdmissionRegistry,
  RunAdmissionSchema,
  readRunAdmissions,
  writeRunAdmissions,
} from './admission-registry.ts';
import { returnTurn, shortTurn, turnAfter, turnWithNext } from './delivery-turn.ts';
import { recordRunArrival } from './queue-arrivals.ts';
import {
  acquireRunHolderLease,
  probeRunHolderLease,
  removeRunHolderLease,
} from './queue-lease.ts';
import { NOTHING_EXPECTED, type RunExpected, writeRunExpected } from './run-expected.ts';
import { passedByShort } from './run-line-order.ts';
import {
  describeBusyResource,
  type ExternalResourceLockProbe,
  findBusyResource,
  findBusyWaiterIds,
  probeBusyExternalResources,
  readAllRunNeeds,
} from './run-needs.ts';
import {
  hasRunOrigin,
  type RunInitiator,
  type RunOrigin,
  runInitiatorOf,
} from './run-origin.ts';
import {
  judgeWord,
  type OutOfTurnRequest,
  outOfTurnMemoryRefusal,
  RUNS_ABOVE_LIMIT,
  readUsedWords,
  returnWord,
  sourcesHeld,
  spendWord,
} from './run-out-of-turn.ts';
import {
  type RunPlaceOwner,
  removeRunLauncherRecord,
  removeRunPlaceRecord,
  writeRunLauncherRecord,
  writeRunPlaceRecord,
} from './run-place-record.ts';
import { carryRaiseToHolder, standsBehindRaised, writeRunRaises } from './run-raises.ts';
import { type WaitsOn, waitsOnHolders, waitsOnNext } from './run-waits.ts';
import {
  askShortPlace,
  readShortPlace,
  type ShortPlaces,
  type ShortRunRequest,
  shortPlacesOf,
  writeShortPlace,
} from './short-place.ts';
import { RunWorkloadError } from './workload/errors.ts';
import { closeRunWorkloadScope, type RunWorkloadScope } from './workload/scope.ts';

const RELEASE_LOCK_WAIT_MS = 30_000;

async function preProbeAdmissions(
  stateRoot: string,
  probe: ProcessInstanceProbe,
): Promise<ReadonlyMap<string, boolean>> {
  if (probe.probeOwner !== undefined) return new Map();
  let registry: RunAdmissionRegistry;
  try {
    registry = await readRunAdmissions(stateRoot);
  } catch {
    // tolerates: any malformed or transient admission file is still judged fail-closed inside the lock.
    return new Map();
  }
  const entries = await Promise.all(
    registry.admissions.map(async (entry): Promise<[string, boolean]> => {
      const leaseState = await probeRunHolderLease(stateRoot, entry.admissionId);
      if (leaseState === 'held') return [admissionProbeKey(entry), true];
      if (leaseState === 'released') return [admissionProbeKey(entry), false];
      const alive = await admissionProcessIsHeld(entry, probe);
      return [admissionProbeKey(entry), alive];
    }),
  );
  return new Map(entries);
}

export type RunAdmissionOutcome =
  | {
      status: 'admitted';
      admissionId: string;
      held: number;
      limit: number;
      /** The word it started by, when it asked out of turn. */
      outOfTurn: OutOfTurnGrant | null;
      /** It has the place kept for short runs, beside the ordinary ones. */
      shortPlace: boolean;
      /** `unstarted`: the place goes back before its run began, and the word it was given by with it. */
      release: (options?: { unstarted: boolean }) => Promise<void>;
    }
  | {
      status: 'refused';
      reason: string;
      detail: string;
      /** The run waits longer because others were raised before it (`standsBehindRaised`). */
      behindRaised?: boolean;
      /** What it waits for, when it is a refusal the run waits out. */
      waitsOn?: WaitsOn;
    };

/** Whom the place is given to and what is known of the run, beside the admission, for whoever reads it. */
async function writePlaceRecords(
  input: Parameters<typeof admitRun>[0],
  admissionId: string,
): Promise<void> {
  if (input.place) await writeRunPlaceRecord(input.stateRoot, admissionId, input.place);
  const launcherProject = input.place ? undefined : input.project;
  const origin: RunOrigin = {
    task: input.task ?? null,
    initiator:
      input.initiator === undefined
        ? runInitiatorOf(input.launchedBy, {})
        : input.initiator,
    actor: input.actor ?? null,
  };
  await writeRunLauncherRecord(input.stateRoot, admissionId, {
    ...(launcherProject === undefined ? {} : { project: launcherProject }),
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.launchedBy ? { launchedBy: input.launchedBy } : {}),
    ...(input.kind ? { kind: input.kind } : {}),
    ...(hasRunOrigin(origin) ? { origin } : {}),
    ...(input.expected ? { expected: { ...NOTHING_EXPECTED, ...input.expected } } : {}),
    ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
  });
}

/** Check whether the caller's or waiting runs' declared shared resources are currently held. */
async function evaluateRunNeeds(input: {
  stateRoot: string;
  needs?: readonly string[];
  resourceLocks?: Readonly<Record<string, string>>;
  probeResourceLock?: ExternalResourceLockProbe;
  living: RunAdmissionRegistry['admissions'];
  line: readonly { waitId: string }[];
}): Promise<{
  refusal: { reason: string; detail: string; waitsOn: WaitsOn } | null;
  busyWaiters: Set<string>;
}> {
  const [holderNeeds, waiterNeeds] = await Promise.all([
    readAllRunNeeds(
      input.stateRoot,
      input.living.map((entry) => entry.admissionId),
    ),
    readAllRunNeeds(
      input.stateRoot,
      input.line.map((waiter) => waiter.waitId),
    ),
  ]);
  const referenced = new Set<string>(input.needs ?? []);
  for (const list of waiterNeeds.values()) {
    for (const resource of list) referenced.add(resource);
  }
  const externallyBusy = await probeBusyExternalResources({
    resources: referenced,
    ...(input.resourceLocks === undefined ? {} : { resourceLocks: input.resourceLocks }),
    ...(input.probeResourceLock === undefined ? {} : { probe: input.probeResourceLock }),
  });
  const holders = input.living.map((entry) => ({
    id: entry.admissionId,
    label: entry.label,
    pid: entry.pid,
  }));
  const busy =
    input.needs && input.needs.length > 0
      ? findBusyResource({
          needs: input.needs,
          holders,
          holderNeeds,
          externallyBusy,
        })
      : null;
  if (busy !== null) {
    const { resource, holder } = busy;
    return {
      refusal: {
        reason: 'run-admission-resource-busy',
        detail: describeBusyResource(busy),
        waitsOn: await waitsOnHolders(
          input.stateRoot,
          input.living.filter(
            ({ admissionId }) => holder.kind === 'run' && holder.id === admissionId,
          ),
          { resource, unregistered: holder.kind === 'external' },
        ),
      },
      busyWaiters: new Set(),
    };
  }
  return {
    refusal: null,
    busyWaiters: findBusyWaiterIds({
      line: input.line,
      waiterNeeds,
      holders,
      holderNeeds,
      externallyBusy,
    }),
  };
}

async function checkAdmissionCapacity(input: {
  stateRoot: string;
  managedWorkload: boolean;
  taken: number;
  concurrentRuns: number;
  living: RunAdmissionRegistry['admissions'];
  memory?: RunMemoryRequest;
  outOfTurn?: OutOfTurnRequest;
  disk?: RunDiskRequest;
  measureDisk?: typeof measureRunDisk;
  cache?: { root: string; mode: RunCacheAccess['mode'] };
}): Promise<
  | { status: 'refused'; reason: string; detail: string; writeLiving: boolean }
  | {
      status: 'ok';
      measured: Awaited<ReturnType<typeof measureRunDisk>> | undefined;
      cache: Awaited<ReturnType<typeof measureRunCache>> | undefined;
    }
> {
  const measured = input.disk
    ? await (input.measureDisk ?? measureRunDisk)(input.disk.scratchRoot)
    : undefined;
  /* A run alone on the node is judged by its own gate; only a shared node has reservations to weigh. */
  if (input.memory && (input.managedWorkload || input.living.length > 0)) {
    const refusal = await memoryBesideHolders(
      input.stateRoot,
      input.memory,
      input.living,
    );
    if (refusal) return { status: 'refused', ...refusal, writeLiving: true };
  }
  if (input.outOfTurn && input.taken >= input.concurrentRuns) {
    const refusal = await outOfTurnMemoryRefusal(input.outOfTurn);
    if (refusal) return { status: 'refused', ...refusal, writeLiving: true };
  }
  if (input.disk && measured) {
    const refusal = runDiskRefusal({
      request: input.disk,
      measured,
      held: input.living,
    });
    if (refusal) return { status: 'refused', ...refusal, writeLiving: true };
  }
  const cache = input.cache ? await measureRunCache(input.cache) : undefined;
  if (cache) {
    if (!measured || cache.filesystem !== measured.filesystem)
      throw new RunWorkloadError(
        'run-admission-cache-filesystem-mismatch',
        'cache writes are outside the reserved filesystem',
      );
    if (
      input.living.some(
        (entry) =>
          entry.cache?.root === cache.root ||
          (entry.cache?.filesystem === cache.filesystem &&
            entry.cache.inode === cache.inode),
      )
    )
      return {
        status: 'refused',
        reason: 'run-admission-cache-busy',
        detail: `Cache ${cache.root} has an active writer or maintenance scope.`,
        writeLiving: false,
      };
  }
  return { status: 'ok', measured, cache };
}

/** The runs that can take a place now, in their order, and whose turn that makes it. */
async function nextInLine(
  stateRoot: string,
  settled: Awaited<ReturnType<typeof settleRunLine>>,
  busy: { busyWords: ReadonlySet<string>; busyWaiters: ReadonlySet<string> },
) {
  const { line, turn, standing } = settled;
  const ready = readyRuns({ ...settled, ...busy });
  const next = turnWithNext(turn, line, ready, standing);
  return { ready, turn: await keepDeliveryTurn(stateRoot, line, turn, next) };
}

/**
 * The refusal of a run whose turn it is not, with what it waits for: the one before it in the line, or those
 * that hold the places. `null` when it is short and may take the place kept for such runs.
 */
async function refusalUnlessShort(
  input: Pick<
    Parameters<typeof admitRun>[0],
    'stateRoot' | 'waitId' | 'short' | 'outOfTurn'
  >,
  refused: NonNullable<ReturnType<typeof refusalInTurn>>,
  known: {
    shortPlaces: ShortPlaces;
    living: RunAdmissionRegistry['admissions'];
    taken: number;
    ready: Awaited<ReturnType<typeof nextInLine>>['ready'];
    settled: Awaited<ReturnType<typeof settleRunLine>>;
    busyWords: ReadonlySet<string>;
  },
): Promise<{
  reason: string;
  detail: string;
  behindRaised: boolean;
  waitsOn: WaitsOn;
} | null> {
  const { stateRoot, waitId } = input;
  const { shortPlaces, taken, ready, settled } = known;
  const { expected, standing } = settled;
  const waitsFor = input.short
    ? (shortTurn(ready, { expected, standing, waitId }) ??
      (await askShortPlace(input.short, shortPlaces)))
    : '';
  if (waitsFor === null) return null;
  const { reason, detail, next } = refused;
  const ordinary = known.living.filter((entry) => !shortPlaces.within.includes(entry));
  return {
    reason,
    detail: waitsFor === '' ? detail : `${detail} It is short, and ${waitsFor}.`,
    /* A run above the limit holds the next place to be freed, so others wait longer for it too. */
    behindRaised:
      standsBehindRaised(settled.raises, waitId) ||
      (input.outOfTurn === undefined && known.busyWords.size > 0),
    waitsOn:
      next === undefined
        ? await waitsOnHolders(stateRoot, ordinary, {
            unregistered: taken > ordinary.length,
          })
        : waitsOnNext(next, expected.get(next.waitId)?.deliveries ?? []),
  };
}

/** One more short run took an ordinary place before the long run that is next. */
async function countPassed(
  stateRoot: string,
  next: ReturnType<typeof passedByShort>,
): Promise<void> {
  if (next === null) return;
  const { waitId, expected } = next;
  await writeRunExpected(stateRoot, waitId, {
    ...expected,
    passed: expected.passed + 1,
  });
}

/**
 * Take one of the node's places, or be told there is none.
 *
 * Decision and write are one step under the lock, because two runs deciding
 * against the same count is precisely the race the count exists to lose.
 */
export async function admitRun(input: {
  stateRoot: string;
  concurrentRuns: number;
  label: string;
  pid?: number;
  now?: () => Date;
  probeOwner?: ProcessInstanceProbe['probeOwner'];
  readProcessIdentity?: ProcessInstanceProbe['readProcessIdentity'];
  signal?: AbortSignal;
  waitMs?: number;
  /**
   * The caller's entry in the line (`enterRunQueue`), when it stands in it. A free place goes to
   * the first living waiter; a caller that is not that waiter, or stands in no line, is refused as
   * `run-admission-queued` while anyone waits, so nobody passes a run that waited longer.
   */
  waitId?: string;
  /**
   * The run scopes alive on the node that are not this caller's own.
   *
   * Each is a run holding a place whether or not it registered one: a run that died by a signal
   * nothing catches gives nothing back, and its scope stays alive for as long as anything it
   * started does. A place is held while the registry has a living owner or a scope is alive,
   * and a run that is both counts once, so the larger of the two is the count.
   */
  liveScopes?: readonly string[];
  workload?: RunWorkloadScope;
  disk?: RunDiskRequest;
  cache?: { root: string; mode: RunCacheAccess['mode'] };
  measureDisk?: typeof measureRunDisk;
  memory?: RunMemoryRequest;
  /**
   * Ask out of turn (`run-out-of-turn.ts`): pass the line and, when every place is taken, start as the
   * one run above `concurrentRuns`. Memory and disk are judged as ever.
   */
  outOfTurn?: OutOfTurnRequest;
  /** Take the place kept for short runs (`short-place.ts`) when no ordinary one is to be had. */
  short?: ShortRunRequest;
  /** What the node knows of its length, for whoever reads the queue. */
  expected?: Omit<RunExpected, 'passed'>;
  /** Whom the place is given to, written beside the admission for observers (`run-place-record.ts`). */
  place?: RunPlaceOwner;
  /** Project attribution for queue-only places without a systemd scope (`run-launcher/v1`). */
  project?: string | null;
  /** Working directory (checkout root) the run was started in (`run-cwd/v1`). */
  cwd?: string | null;
  /** Hold a live kernel `flock` beside the admission so SIGKILL releases the slot immediately. */
  holderLease?: boolean;
  /** Boundary-verified launcher (`WorkOwner`) when proven for the launching process. */
  launchedBy?: WorkOwner | null;
  /** Typed workload kind (`gate`, `build`, `test`, `acceptance`, `verify`, `quality`, `release`). */
  kind?: RunProgressKind | null;
  /** The task the run is for, as its caller names it (`run-origin/v1`). */
  task?: string | null;
  /** Who started the run, when the caller resolved it; the proven launcher otherwise. */
  initiator?: RunInitiator | null;
  /** Structured actor resolved via `resolveActorAsync()` (`run-actor/v1`). */
  actor?: Actor | null;
  /** Test override for stopping an orphaned `run-places` scope when its owner PID has died. */
  stopRunPlaceScope?: StopRunPlaceScope;
  /** How long the others let a delivery go first (the setting `delivery-wait-limit`). */
  deliveryLimitMs?: number;
  /** Exclusive shared resources the run declares with `--needs`. */
  needs?: readonly string[];
  /** Node setting `resource-locks` mapping resource names to external `flock` lock file paths. */
  resourceLocks?: Readonly<Record<string, string>>;
  /** Test override for probing external `flock` lock files. */
  probeResourceLock?: ExternalResourceLockProbe;
}): Promise<RunAdmissionOutcome> {
  input.signal?.throwIfAborted();
  z.number().int().positive().parse(input.concurrentRuns);
  z.string().min(1).parse(input.label);
  const pid = input.pid ?? process.pid;
  z.number().int().positive().parse(pid);
  const now = input.now ?? (() => new Date());
  const admissionId = randomUUID();
  const managedWorkload = input.workload !== undefined;
  if ((input.disk || input.cache) && !managedWorkload)
    throw new RunWorkloadError('run-admission-resource-scope-required');
  /* Pre-probe existing holders and waiters outside the lock so process probes never stall other writers. */
  const [preProbedAdmissions, preProbedWaiters] = await Promise.all([
    preProbeAdmissions(input.stateRoot, input),
    preProbeQueueWaiters(input.stateRoot, input),
  ]);
  const admitted = await withAdmissionLock(input, async () => {
    input.signal?.throwIfAborted();
    const registry = await readRunAdmissions(input.stateRoot);
    const { held: living, reclaimedScopes } = await livingAdmissions(
      registry,
      input,
      input.stateRoot,
      {
        ...(input.liveScopes === undefined ? {} : { liveScopes: input.liveScopes }),
        ...(input.stopRunPlaceScope === undefined
          ? {}
          : { stopRunPlaceScope: input.stopRunPlaceScope }),
        preProbed: preProbedAdmissions,
      },
    );
    input.signal?.throwIfAborted();
    const scopes = (input.liveScopes ?? []).filter((unit) => !reclaimedScopes.has(unit));
    const settled = await settleRunLine(input.stateRoot, {
      ...input,
      preProbed: preProbedWaiters,
      holders: new Set(living.map((entry) => entry.admissionId)),
    });
    const { line, raises, expected, standing } = settled;
    const used = input.outOfTurn
      ? await readUsedWords(input.stateRoot)
      : // tolerates: a run in turn asks the words only whose wait to lengthen; a broken file stops nobody but a run that names a word.
        await readUsedWords(input.stateRoot).catch(() => []);
    const holders = new Set(living.map((entry) => entry.admissionId));
    const busyWords = sourcesHeld(used, holders);
    const project = input.place?.project ?? input.project ?? null;
    const judged = input.outOfTurn
      ? judgeWord({ used, word: input.outOfTurn.word, project, now: now(), holders })
      : null;
    if (judged !== null && 'reason' in judged) {
      await writeRunAdmissions(input.stateRoot, living);
      return {
        status: 'refused',
        ...judged,
        waitsOn: await waitsOnHolders(input.stateRoot, living),
      } satisfies RunAdmissionOutcome;
    }
    const needsCheck = await evaluateRunNeeds({
      stateRoot: input.stateRoot,
      ...(input.needs === undefined ? {} : { needs: input.needs }),
      ...(input.resourceLocks === undefined
        ? {}
        : { resourceLocks: input.resourceLocks }),
      ...(input.probeResourceLock === undefined
        ? {}
        : { probeResourceLock: input.probeResourceLock }),
      living,
      line,
    });
    if (needsCheck.refusal !== null) {
      await writeRunAdmissions(input.stateRoot, living);
      return { status: 'refused', ...needsCheck.refusal } satisfies RunAdmissionOutcome;
    }
    const limit = input.concurrentRuns + (input.outOfTurn ? RUNS_ABOVE_LIMIT : 0);
    const shortPlaces = shortPlacesOf({
      living,
      held: await readShortPlace(input.stateRoot),
      concurrentRuns: input.concurrentRuns,
      now: now(),
    });
    const taken = Math.max(living.length, scopes.length) - shortPlaces.within.length;
    const { busyWaiters } = needsCheck;
    const busy = { busyWords, busyWaiters };
    const { ready, turn } = await nextInLine(input.stateRoot, settled, busy);
    const refusedInTurn = refusalInTurn({
      ...input,
      living,
      scopes,
      limit,
      taken,
      line,
      raises,
      ready,
      standing,
    });
    if (refusedInTurn !== null) {
      const known = { shortPlaces, living, taken, ready, settled, busyWords };
      const refusal = await refusalUnlessShort(input, refusedInTurn, known);
      if (refusal !== null) {
        await writeRunAdmissions(input.stateRoot, living);
        return { status: 'refused', ...refusal } satisfies RunAdmissionOutcome;
      }
    }
    const capacity = await checkAdmissionCapacity({
      stateRoot: input.stateRoot,
      managedWorkload,
      taken,
      concurrentRuns: input.concurrentRuns,
      living,
      ...(input.memory ? { memory: input.memory } : {}),
      ...(input.outOfTurn ? { outOfTurn: input.outOfTurn } : {}),
      ...(input.disk ? { disk: input.disk } : {}),
      ...(input.measureDisk ? { measureDisk: input.measureDisk } : {}),
      ...(input.cache ? { cache: input.cache } : {}),
    });
    if (capacity.status === 'refused') {
      if (capacity.writeLiving) await writeRunAdmissions(input.stateRoot, living);
      return {
        status: 'refused',
        reason: capacity.reason,
        detail: capacity.detail,
        waitsOn: await waitsOnHolders(input.stateRoot, living),
      } satisfies RunAdmissionOutcome;
    }
    const { measured, cache } = capacity;
    const processIdentity = await observeAdmissionProcess(pid, input);
    if (!processIdentity)
      throw new RunWorkloadError(
        'run-admission-owner-unverifiable',
        'process lifetime is unavailable',
      );
    const entry = RunAdmissionSchema.parse({
      admissionId,
      pid,
      label: input.label,
      admittedAt: now().toISOString(),
      process: processIdentity,
      ...(input.memory ? { budget: input.memory.budget } : {}),
      ...(input.workload ? { workload: input.workload } : {}),
      ...(input.disk && measured
        ? {
            disk: {
              root: measured.root,
              filesystem: measured.filesystem,
              bytes: input.disk.bytes,
            },
          }
        : {}),
      ...(cache ? { cache } : {}),
    });
    input.signal?.throwIfAborted();
    let releaseLease: (() => Promise<void>) | null = null;
    if (input.holderLease) {
      releaseLease = await acquireRunHolderLease(input.stateRoot, admissionId);
    }
    try {
      await writePlaceRecords(input, admissionId);
      if (judged)
        await spendWord(input.stateRoot, used, {
          ...judged.grant,
          admissionId,
          label: entry.label,
          project,
          actor: input.actor ?? null,
          startedAt: entry.admittedAt,
        });
      if (refusedInTurn !== null)
        await writeShortPlace(input.stateRoot, [
          ...shortPlaces.given.map((run) => run.admissionId),
          admissionId,
        ]);
      await writeRunAdmissions(input.stateRoot, [...living, entry]);
      await keepDeliveryTurn(
        input.stateRoot,
        line,
        turn,
        turnAfter(turn, { waitId: input.waitId, admissionId, ready, standing }),
      );
      if (refusedInTurn === null && input.short)
        await countPassed(input.stateRoot, passedByShort(line, expected));
      const carried = carryRaiseToHolder(raises, input.waitId, admissionId);
      if (carried !== null) await writeRunRaises(input.stateRoot, carried);
      if (input.signal?.aborted) {
        await writeRunAdmissions(input.stateRoot, living);
        if (input.outOfTurn) await returnWord(input.stateRoot, admissionId);
        await removeRunPlaceRecord(input.stateRoot, admissionId);
        await removeRunLauncherRecord(input.stateRoot, admissionId);
        await releaseLease?.();
        input.signal.throwIfAborted();
      }
      await recordRunArrival(input.stateRoot, {
        type: 'started',
        token: entry.admissionId,
        occurredAt: entry.admittedAt,
        label: entry.label,
        pid: entry.pid,
        kind: input.kind ?? null,
        memoryMb: entry.budget?.memoryMb ?? null,
      });
      return {
        status: 'taken' as const,
        held: living.length + 1,
        releaseLease,
        outOfTurn: judged?.grant ?? null,
        shortPlace: refusedInTurn !== null,
      };
    } catch (error) {
      await releaseLease?.();
      throw error;
    }
  });
  if (admitted.status === 'refused') return admitted;
  return {
    status: 'admitted',
    admissionId,
    held: admitted.held,
    limit: input.concurrentRuns,
    outOfTurn: admitted.outOfTurn,
    shortPlace: admitted.shortPlace,
    release: async (options) => {
      try {
        await releaseRun({
          stateRoot: input.stateRoot,
          admissionId,
          unstarted: options?.unstarted === true,
        });
      } finally {
        await admitted.releaseLease?.();
      }
    },
  };
}

/** Give the place back. Idempotent: a place given back twice is given back once. */
export async function releaseRun(input: {
  stateRoot: string;
  admissionId: string;
  /** The run never began: the word it was given its place by is good again. */
  unstarted?: boolean;
  signal?: AbortSignal;
  waitMs?: number;
}): Promise<void> {
  z.uuid().parse(input.admissionId);
  await withAdmissionLock(
    {
      ...input,
      waitMs: input.waitMs ?? RELEASE_LOCK_WAIT_MS,
    },
    async () => {
      input.signal?.throwIfAborted();
      const registry = await readRunAdmissions(input.stateRoot);
      const own = registry.admissions.find(
        (entry) => entry.admissionId === input.admissionId,
      );
      if (own?.workload) {
        own.workload.phase = 'closing';
        await writeRunAdmissions(input.stateRoot, registry.admissions);
        await closeRunWorkloadScope(own.workload);
        await rm(path.join(input.stateRoot, 'workloads', own.admissionId), {
          recursive: true,
          force: true,
        });
      }
      await writeRunAdmissions(
        input.stateRoot,
        registry.admissions.filter((entry) => entry.admissionId !== input.admissionId),
      );
      if (input.unstarted) {
        await returnWord(input.stateRoot, input.admissionId);
        await returnTurn(input.stateRoot, input.admissionId);
      }
      await removeRunPlaceRecord(input.stateRoot, input.admissionId);
      await removeRunLauncherRecord(input.stateRoot, input.admissionId);
      await removeRunHolderLease(input.stateRoot, input.admissionId);
    },
  );
}

/** What an operator reads when the node had no place to give. */
export function describeRunAdmission(outcome: RunAdmissionOutcome): string {
  return outcome.status === 'admitted'
    ? `admitted: ${outcome.held} of ${outcome.limit} run place(s) on this node are held${outcome.shortPlace ? ', this run in the short place' : outcome.held > outcome.limit ? ', this run above the limit' : ''}`
    : `${outcome.reason}: ${outcome.detail}`;
}
