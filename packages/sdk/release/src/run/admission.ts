import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { WorkOwner } from 'stitchkit/service-host/work';
import { z } from 'zod';
import type { Actor } from '../../../src/actor.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import type { RunProgressKind } from '../../../src/run-progress-contract.ts';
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
import { type RunMemoryRequest, runMemoryRefusal } from './admission-memory.ts';
import {
  admissionProcessIsHeld,
  observeAdmissionProcess,
  type ProcessInstanceProbe,
} from './admission-process.ts';
import { ageRunWaiters, preProbeQueueWaiters } from './admission-queue.ts';
import {
  parseRegistry,
  type RunAdmissionRegistry,
  RunAdmissionSchema,
  runAdmissionsFile,
  writeRunAdmissions,
} from './admission-registry.ts';
import { recordRunArrival } from './queue-arrivals.ts';
import {
  acquireRunHolderLease,
  probeRunHolderLease,
  removeRunHolderLease,
} from './queue-lease.ts';
import {
  hasRunOrigin,
  type RunInitiator,
  type RunOrigin,
  runInitiatorOf,
} from './run-origin.ts';
import {
  type RunPlaceOwner,
  removeRunLauncherRecord,
  removeRunPlaceRecord,
  writeRunLauncherRecord,
  writeRunPlaceRecord,
} from './run-place-record.ts';
import { RunWorkloadError } from './workload/errors.ts';
import { closeRunWorkloadScope, type RunWorkloadScope } from './workload/scope.ts';

export async function readRunAdmissions(
  stateRoot: string,
): Promise<RunAdmissionRegistry> {
  // Synchronous: the node event indexer reads it every two seconds, and a pool round trip costs more.
  let raw: string | null;
  try {
    raw = readFileSync(runAdmissionsFile(stateRoot), 'utf8');
  } catch (error) {
    if (!isMissing(error))
      throw new RunWorkloadError('run-admissions-unreadable', 'registry IO failed', {
        cause: error,
      });
    raw = null;
  }
  if (raw === null) return { schema: 'run-admissions/v2', admissions: [] };
  /*
   * A damaged registry is not an empty one, and reading it as empty would admit
   * every run on the machine at once — the exact state this exists to prevent,
   * reached through the failure of the thing preventing it. Unparseable bytes
   * and bytes that parse into the wrong shape are the same fact here.
   */
  return parseRegistry(raw, runAdmissionsFile(stateRoot));
}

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
      release: () => Promise<void>;
    }
  | { status: 'refused'; reason: string; detail: string };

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
  /** Whom the place is given to, written beside the admission for observers (`run-place-record.ts`). */
  place?: RunPlaceOwner;
  /** Project attribution for queue-only places without a systemd scope (`run-launcher/v1`). */
  project?: string | null;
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
    if (living.length >= input.concurrentRuns || scopes.length >= input.concurrentRuns) {
      await writeRunAdmissions(input.stateRoot, living);
      const unregistered =
        living.length < input.concurrentRuns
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
      return {
        status: 'refused',
        reason: 'run-admission-full',
        detail: `this node admits ${input.concurrentRuns} concurrent run(s) and is holding that many; the policy that names the number is the same one that sizes each run's budget. ${occupied}${unregistered}`,
      } satisfies RunAdmissionOutcome;
    }
    const line = await ageRunWaiters(input.stateRoot, {
      ...input,
      preProbed: preProbedWaiters,
    });
    const first = line[0];
    if (first && first.waitId !== input.waitId) {
      await writeRunAdmissions(input.stateRoot, living);
      const position = line.findIndex((waiter) => waiter.waitId === input.waitId);
      return {
        status: 'refused',
        reason: 'run-admission-queued',
        detail: `the place goes to the first in line: ${describeWaiter(first)}${position > 0 ? `; this run is number ${position + 1} of ${line.length}` : `; ${line.length} run(s) wait before this one`}.`,
      } satisfies RunAdmissionOutcome;
    }
    const measured = input.disk
      ? await (input.measureDisk ?? measureRunDisk)(input.disk.scratchRoot)
      : undefined;
    /* A run alone on the node is judged by its own gate; only a shared node has reservations to weigh. */
    if (input.memory && (managedWorkload || living.length > 0)) {
      const refusal = runMemoryRefusal({
        request: input.memory.budget,
        availableBytes: await input.memory.measureAvailableBytes(),
        held: living,
      });
      if (refusal) {
        await writeRunAdmissions(input.stateRoot, living);
        return { status: 'refused', ...refusal } satisfies RunAdmissionOutcome;
      }
    }
    if (input.disk && measured) {
      const refusal = runDiskRefusal({ request: input.disk, measured, held: living });
      if (refusal) {
        await writeRunAdmissions(input.stateRoot, living);
        return { status: 'refused', ...refusal } satisfies RunAdmissionOutcome;
      }
    }
    const cache = input.cache ? await measureRunCache(input.cache) : undefined;
    if (cache) {
      if (!measured || cache.filesystem !== measured.filesystem)
        throw new RunWorkloadError(
          'run-admission-cache-filesystem-mismatch',
          'cache writes are outside the reserved filesystem',
        );
      if (
        living.some(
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
        } satisfies RunAdmissionOutcome;
    }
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
      if (input.place)
        await writeRunPlaceRecord(input.stateRoot, admissionId, input.place);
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
        ...(input.launchedBy ? { launchedBy: input.launchedBy } : {}),
        ...(input.kind ? { kind: input.kind } : {}),
        ...(hasRunOrigin(origin) ? { origin } : {}),
      });
      await writeRunAdmissions(input.stateRoot, [...living, entry]);
      if (input.signal?.aborted) {
        await writeRunAdmissions(input.stateRoot, living);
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
      return { held: living.length + 1, releaseLease };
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
    release: async () => {
      try {
        await releaseRun({ stateRoot: input.stateRoot, admissionId });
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
      await removeRunPlaceRecord(input.stateRoot, input.admissionId);
      await removeRunLauncherRecord(input.stateRoot, input.admissionId);
      await removeRunHolderLease(input.stateRoot, input.admissionId);
    },
  );
}

function describeWaiter(waiter: {
  label: string;
  pid: number;
  project: string | null;
  priority: number;
  waitingSince: string;
}): string {
  const project = waiter.project === null ? '' : ` of ${waiter.project}`;
  const priority = waiter.priority > 0 ? `, priority ${waiter.priority}` : '';
  return `PID ${waiter.pid}: ${JSON.stringify(waiter.label)}${project}, waiting since ${waiter.waitingSince}${priority}`;
}

/** What an operator reads when the node had no place to give. */
export function describeRunAdmission(outcome: RunAdmissionOutcome): string {
  return outcome.status === 'admitted'
    ? `admitted: ${outcome.held} of ${outcome.limit} run place(s) on this node are held`
    : `${outcome.reason}: ${outcome.detail}`;
}
