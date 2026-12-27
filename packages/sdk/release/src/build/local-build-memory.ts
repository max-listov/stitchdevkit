import { totalmem } from 'node:os';
import { z } from 'zod';
import type { StageOperatorInput } from '../engine/command.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import { heldNodeRunMemoryLimit } from '../node/held-run.ts';
import {
  type CgroupMemoryRoom,
  measureAvailableMemory,
  measureCgroupMemoryRoom,
  ownCgroup,
} from '../system/cgroup-memory.ts';
import type { BuildResourcePolicy } from './build-resource-contract.ts';
import { BuildResourceLimitsSchema } from './build-resource-limits.ts';
import {
  readBuildResourcePolicy,
  resolveBuildResourceLimits,
} from './build-resource-policy.ts';
import {
  type LocalBuildMemoryReclaim,
  type PendingCommand,
  type RunningLedger,
  roomBeside,
  tryReclaimIdleHeadroom,
} from './local-build-memory-ledger.ts';
import {
  type LocalBuildMemoryAdmissionRecord,
  reportLocalBuildMemoryAdmission,
} from './local-build-memory-record.ts';
import type { LocalMemoryAdmissionMode } from './local-memory-admission-mode.ts';

export interface LocalMemoryMeasurement {
  availableMemoryBytes: number;
  hostAvailableMemoryBytes: number;
  /** All the memory the machine has; a budget above it fits no order of the commands. Absent when unknown. */
  hostTotalMemoryBytes?: number;
  cgroup: CgroupMemoryRoom | { status: 'not-applicable' };
}
export class LocalBuildMemoryRefusedError extends Error {
  readonly code = 'local-build-memory-refused';
  constructor(
    readonly detail: {
      reason:
        | 'headroom-insufficient'
        | 'measurement-unavailable'
        | 'class-policy-unavailable';
      requiredBytes: number | null;
      measurement: LocalMemoryMeasurement | null;
      command: string;
      /** The memory of the node run place the command was refused in, when it was refused inside one. */
      placeMemoryLimitBytes?: number;
    },
    options?: ErrorOptions,
  ) {
    super(
      `${detail.reason}: local command ${detail.command} was not admitted; required=${detail.requiredBytes ?? 'unknown'} available=${detail.measurement?.availableMemoryBytes ?? 'unknown'} cgroup=${detail.measurement?.cgroup.status === 'limited' || detail.measurement?.cgroup.status === 'unavailable' ? detail.measurement.cgroup.path : (detail.measurement?.cgroup.status ?? 'unknown')}${detail.placeMemoryLimitBytes === undefined ? '' : ` node-run-place=${detail.placeMemoryLimitBytes}: the command declares more than the node's run place holds, so it cannot run in it even alone`}`,
      options,
    );
    this.name = 'LocalBuildMemoryRefusedError';
  }
}
/** Native local headroom includes every parent and the cgroup mount root. */
export async function measureLocalBuildMemory(
  input: {
    platform?: NodeJS.Platform;
    group?: string | null;
    cgroupRoot?: string;
    hostAvailableMemoryBytes?: number;
    hostTotalMemoryBytes?: number;
  } = {},
): Promise<LocalMemoryMeasurement> {
  const host = z
    .number()
    .nonnegative()
    .parse(input.hostAvailableMemoryBytes ?? (await measureAvailableMemory()));
  const group = input.group === undefined ? ownCgroup() : input.group;
  const cgroup: LocalMemoryMeasurement['cgroup'] =
    (input.platform ?? process.platform) !== 'linux'
      ? { status: 'not-applicable' }
      : group === null
        ? { status: 'unavailable', path: '/', reason: 'hierarchy-unreadable' }
        : await measureCgroupMemoryRoom({
            group,
            cgroupRoot: input.cgroupRoot,
            strict: true,
            includeRoot: true,
          });
  return {
    availableMemoryBytes:
      cgroup.status === 'limited' ? Math.min(host, cgroup.headroomBytes) : host,
    hostAvailableMemoryBytes: host,
    hostTotalMemoryBytes: input.hostTotalMemoryBytes ?? totalmem(),
    cgroup,
  };
}
/**
 * How a command that does not fit beside nothing starts, or `null` when a bound refuses it.
 *
 * Inside a node run place it starts alone when the place holds it. Outside one, a cgroup's limit is
 * a bound the kernel enforces: what does not fit its headroom is killed inside it, so it is refused
 * before it starts, as a budget above all the machine's memory is. The machine's free memory is not
 * a bound, and a command that declares nothing starts in exactly this state.
 */
function aloneOrRefused(
  requiredBytes: number,
  measured: LocalMemoryMeasurement,
  place: { memoryLimitBytes: number | null } | null,
): 'in-node-run' | 'short-of-memory' | null {
  if (place !== null)
    return place.memoryLimitBytes === null || requiredBytes <= place.memoryLimitBytes
      ? 'in-node-run'
      : null;
  const pastCgroup =
    measured.cgroup.status === 'limited' && requiredBytes > measured.cgroup.headroomBytes;
  const pastMachine =
    requiredBytes > (measured.hostTotalMemoryBytes ?? Number.POSITIVE_INFINITY);
  return pastCgroup || pastMachine ? null : 'short-of-memory';
}
/** The run place this process holds, sized by its scope; `null` outside one. */
function heldPlace(): { memoryLimitBytes: number | null } | null {
  const memoryLimitBytes = heldNodeRunMemoryLimit();
  return memoryLimitBytes === undefined ? null : { memoryLimitBytes };
}
export interface LocalBuildMemoryAdmission {
  run(
    input: StageOperatorInput,
    execute: (input: StageOperatorInput) => Promise<void>,
  ): Promise<void>;
}
/** Every waiting command is refused for one reason: the room could not be measured. */
function refuseAllUnmeasured(
  pending: PendingCommand[],
  measurement: LocalMemoryMeasurement | null,
  cause?: unknown,
): void {
  for (const request of pending.splice(0)) {
    request.detach();
    request.reject(
      new LocalBuildMemoryRefusedError(
        {
          reason: 'measurement-unavailable',
          requiredBytes: request.requiredBytes,
          measurement,
          command: request.input.command,
        },
        cause === undefined ? undefined : { cause },
      ),
    );
  }
}

async function resolveRequiredBytes(
  command: StageOperatorInput,
  declaredPolicy: () => Promise<BuildResourcePolicy | null>,
): Promise<number | null> {
  const limits =
    command.buildResourceLimits === undefined
      ? undefined
      : BuildResourceLimitsSchema.parse(command.buildResourceLimits);
  if (!command.buildResourceClass && limits?.memoryMb !== undefined)
    return limits.memoryMb * 1024 * 1024;
  if (!command.buildResourceClass && !limits) return null;
  const declared = await declaredPolicy();
  if (declared)
    return (
      resolveBuildResourceLimits(declared, command.buildResourceClass, limits).resource
        .memoryMb *
      1024 *
      1024
    );
  if (command.buildResourceClass)
    throw new LocalBuildMemoryRefusedError({
      reason: 'class-policy-unavailable',
      requiredBytes: null,
      measurement: null,
      command: command.command,
    });
  return null;
}

/**
 * Admit each command as soon as its declared memory fits beside the running ones, measuring
 * when a command arrives and when one ends.
 *
 * Every waiting command is considered, not only the oldest: one that fits starts, one that does
 * not waits. The oldest command that did not fit is then owed the memory that frees: later
 * commands may pass it in the measurement that found it waiting and in no later one, so its
 * wait is bounded by the commands already running. One that does not fit the machine's free
 * memory while nothing runs starts alone, as a command that declares nothing does
 * (`alone-short-of-memory`). It is refused only by a bound that no order of the commands moves: a
 * cgroup limit whose headroom it exceeds, the machine's total memory, a node's run place it does not
 * fit (`nodeRunPlace`), or a machine with no memory free at all.
 */
export function createLocalBuildMemoryAdmission(
  input: {
    signal?: AbortSignal;
    measure?: () => Promise<LocalMemoryMeasurement>;
    /** Where the node's class policy is read from; the host-apps profile by default. */
    readPolicy?: () => Promise<BuildResourcePolicy | null>;
    /** Where each admission is reported; the engine's evidence line by default. */
    report?: (record: LocalBuildMemoryAdmissionRecord) => void;
    /**
     * The node run place the commands run in, with the memory its scope may use (`null`: no
     * limit); this process's held place by default, `null` outside one.
     *
     * The place was given after the machine's memory was judged for the whole run, and its scope
     * bounds everything the run starts. Measured against that scope a command can only be refused,
     * never freed for: a stage declaring the place's whole budget does not fit beside the gate that
     * started it, and was refused after every test had passed. Inside a place the measurement
     * still orders the commands, so two that do not fit together run one after the other; one that
     * does not fit even then runs alone, and only one that declares more than the place holds is
     * refused, because no order of the commands gives it that.
     */
    nodeRunPlace?: { memoryLimitBytes: number | null } | null;
    /**
     * Optional callback invoked outside a node run place before refusing an idle command for
     * insufficient memory (for example pausing the stands of `pause-stands`). Returns `true`
     * when memory was reclaimed and admission should re-measure; `false` proceeds to refusal.
     */
    reclaimMemory?: LocalBuildMemoryReclaim;
  } = {},
): LocalBuildMemoryAdmission {
  const place = input.nodeRunPlace === undefined ? heldPlace() : input.nodeRunPlace;
  const pending: PendingCommand[] = [];
  const ledger: RunningLedger = {
    count: 0,
    reservedBytes: 0,
    exclusive: false,
    idle: null,
  };
  const measure = input.measure ?? measureLocalBuildMemory;
  const report = input.report ?? reportLocalBuildMemoryAdmission;
  const reclaimMemory = input.reclaimMemory;
  const readPolicy =
    input.readPolicy ??
    (() => resolveHostAppsProfileFile({}).then(readBuildResourcePolicy));
  /** The oldest command found waiting by an earlier measurement; nothing passes it again. */
  let owed: PendingCommand | null = null;
  let pumping = false;
  let again = false;
  let policy: Promise<BuildResourcePolicy | null> | undefined;
  /**
   * The class policy, read once. Only a successful read is kept: a failed one is
   * a failure of that read, and keeping it would refuse every later command with
   * a rejection nobody can retry.
   */
  function declaredPolicy(): Promise<BuildResourcePolicy | null> {
    policy ??= readPolicy().catch((error: unknown) => {
      policy = undefined;
      throw error;
    });
    return policy;
  }
  const requirement = (command: StageOperatorInput) =>
    resolveRequiredBytes(command, declaredPolicy);
  function start(
    request: PendingCommand,
    measured: LocalMemoryMeasurement,
    alone: 'in-node-run' | 'short-of-memory' | null = null,
  ): void {
    pending.splice(pending.indexOf(request), 1);
    if (owed === request) owed = null;
    ledger.count += 1;
    ledger.reservedBytes += request.requiredBytes ?? 0;
    ledger.exclusive = request.requiredBytes === null || alone !== null;
    const runningReservedBytes = ledger.reservedBytes;
    const waited =
      request.waitedForMemoryMs +
      (request.waitingSince === null ? 0 : performance.now() - request.waitingSince);
    const waitedMs = waited > 0 ? Math.max(1, Math.round(waited)) : 0;
    const mode: LocalMemoryAdmissionMode =
      request.requiredBytes === null
        ? 'exclusive-unbudgeted'
        : alone === 'in-node-run'
          ? 'alone-in-node-run'
          : alone === 'short-of-memory'
            ? 'alone-short-of-memory'
            : 'admitted';
    void (async () => {
      request.detach();
      try {
        request.signal?.throwIfAborted();
        report({
          buildResources: 'not-enforced',
          reason: 'non-transferable-local-check',
          localMemoryAdmission: mode,
          command: request.input.command,
          requestedBytes: request.requiredBytes,
          runningReservedBytes:
            request.requiredBytes === null ? null : runningReservedBytes,
          waitedMs,
          measured,
        });
        request.input.onLocalAdmission?.({ mode, waitedMs });
        await request.execute({
          ...request.input,
          ...(request.signal ? { signal: request.signal } : {}),
        });
        request.resolve();
      } catch (error) {
        request.reject(error);
      } finally {
        ledger.count -= 1;
        ledger.reservedBytes -= request.requiredBytes ?? 0;
        ledger.exclusive = false;
        schedule();
      }
    })();
  }
  function refuse(request: PendingCommand, measured: LocalMemoryMeasurement): void {
    pending.splice(pending.indexOf(request), 1);
    if (owed === request) owed = null;
    request.detach();
    request.reject(
      new LocalBuildMemoryRefusedError({
        reason: 'headroom-insufficient',
        requiredBytes: request.requiredBytes,
        measurement: measured,
        command: request.input.command,
        ...(place?.memoryLimitBytes == null
          ? {}
          : { placeMemoryLimitBytes: place.memoryLimitBytes }),
      }),
    );
  }
  /** Whether the command starts now, is refused, or waits for a running one to end. */
  function settle(
    request: PendingCommand,
    measured: LocalMemoryMeasurement,
  ): 'started' | 'refused' | 'waits' {
    const now = performance.now();
    const decision = decide(request, measured);
    if (decision === 'waits-for-memory') request.waitingSince ??= now;
    else if (request.waitingSince !== null) {
      /* The wait for memory ended here: what follows is the order of the commands, or the start. */
      request.waitedForMemoryMs += now - request.waitingSince;
      request.waitingSince = null;
    }
    return decision === 'started' || decision === 'refused' ? decision : 'waits';
  }
  function decide(
    request: PendingCommand,
    measured: LocalMemoryMeasurement,
  ): 'started' | 'refused' | 'waits-for-memory' | 'waits-its-turn' {
    const idle = ledger.count === 0;
    if (idle && measured.availableMemoryBytes === 0 && place === null) {
      refuse(request, measured);
      return 'refused';
    }
    if (request.requiredBytes === null) {
      if (!idle) return 'waits-its-turn';
      start(request, measured);
      return 'started';
    }
    if (ledger.exclusive) return 'waits-its-turn';
    if (request.requiredBytes <= roomBeside(ledger, measured)) {
      start(request, measured);
      return 'started';
    }
    if (!idle) return 'waits-for-memory';
    const alone = aloneOrRefused(request.requiredBytes, measured, place);
    if (alone === null) {
      refuse(request, measured);
      return 'refused';
    }
    start(request, measured, alone);
    return 'started';
  }
  function admit(measured: LocalMemoryMeasurement): void {
    if (ledger.count === 0) ledger.idle = measured;
    if (owed && !pending.includes(owed)) owed = null;
    if (owed && settle(owed, measured) === 'waits') return;
    let waiting: PendingCommand | null = null;
    for (const request of [...pending]) {
      if (request.signal?.aborted) {
        pending.splice(pending.indexOf(request), 1);
        request.detach();
        request.reject(request.signal.reason);
        continue;
      }
      if (settle(request, measured) === 'waits') waiting ??= request;
    }
    owed = waiting;
  }
  async function pump(): Promise<void> {
    try {
      do {
        again = false;
        if (!pending.length) break;
        let measured: LocalMemoryMeasurement;
        const runningBefore = ledger.count;
        try {
          measured = await measure();
        } catch (error) {
          refuseAllUnmeasured(pending, null, error);
          continue;
        }
        /*
         * A measurement that began while a command ran and returned after the last one ended
         * is a reading of a busy machine. Taken as the idle one it refuses a command that fits
         * alone, and stays in the ledger as the room every later command is judged by.
         */
        if (runningBefore > 0 && ledger.count === 0) {
          again = true;
          continue;
        }
        if (measured.cgroup.status === 'unavailable') {
          refuseAllUnmeasured(pending, measured);
          continue;
        }
        if (ledger.count === 0 && place === null && reclaimMemory !== undefined) {
          const outcome = await tryReclaimIdleHeadroom({
            pending,
            owed,
            measured,
            reclaimMemory,
            clearOwed: (candidate) => {
              if (owed === candidate) owed = null;
            },
          });
          if (outcome === 'reclaimed') {
            again = true;
            continue;
          }
          if (outcome === 'error') {
            again = pending.length > 0;
            continue;
          }
        }
        admit(measured);
      } while (again);
    } finally {
      pumping = false;
      if (again) schedule();
    }
  }
  function schedule() {
    again = true;
    if (!pumping) {
      pumping = true;
      queueMicrotask(() => {
        void pump();
      });
    }
  }
  return {
    async run(command, execute) {
      const signals = [input.signal, command.signal].filter(
        (value): value is AbortSignal => value !== undefined,
      );
      const signal = signals.length ? AbortSignal.any(signals) : undefined;
      signal?.throwIfAborted();
      const requiredBytes = await requirement(command);
      signal?.throwIfAborted();
      return new Promise<void>((resolve, reject) => {
        const abort = () => {
          const index = pending.indexOf(request);
          if (index >= 0) {
            pending.splice(index, 1);
            request.detach();
            reject(signal?.reason);
            /* The command the freed memory was owed to is gone: the ones behind it are judged again. */
            schedule();
          }
        };
        const request: PendingCommand = {
          input: command,
          requiredBytes,
          waitingSince: null,
          waitedForMemoryMs: 0,
          reclaimAttempted: false,
          execute,
          resolve,
          reject,
          signal,
          detach: () => signal?.removeEventListener('abort', abort),
        };
        signal?.addEventListener('abort', abort, { once: true });
        pending.push(request);
        schedule();
      });
    },
  };
}
