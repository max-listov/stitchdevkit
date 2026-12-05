import { z } from 'zod';
import type { StageOperatorInput } from '../engine/command.ts';
import { activeStageLog, recordEngineEvidence } from '../engine/stage-log.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import { heldNodeRunMemoryLimit } from '../node/held-run.ts';
import {
  type CgroupMemoryRoom,
  measureAvailableMemory,
  measureCgroupMemoryRoom,
  ownCgroup,
} from '../system/cgroup-memory.ts';
import { gibibytes } from '../terminal/gibibytes.ts';
import {
  BuildResourceLimitsSchema,
  resolveBuildResourceLimits,
} from './build-resource-limits.ts';
import type { BuildResourcePolicy } from './build-resource-policy.ts';
import { readBuildResourcePolicy } from './build-resource-policy.ts';

export interface LocalMemoryMeasurement {
  availableMemoryBytes: number;
  hostAvailableMemoryBytes: number;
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
    cgroup,
  };
}
/** The run place this process holds, sized by its scope; `null` outside one. */
function heldPlace(): { memoryLimitBytes: number | null } | null {
  const memoryLimitBytes = heldNodeRunMemoryLimit();
  return memoryLimitBytes === undefined ? null : { memoryLimitBytes };
}

/** What one local build command was admitted with; the release log keeps it whole. */
export interface LocalBuildMemoryAdmissionRecord {
  buildResources: 'not-enforced';
  reason: 'non-transferable-local-check';
  /**
   * `alone-in-node-run`: inside a node's run place a command that does not fit the room measured
   * while nothing else runs starts alone instead of being refused; the place's scope bounds it.
   */
  localMemoryAdmission: 'exclusive-unbudgeted' | 'admitted' | 'alone-in-node-run';
  command: string;
  requestedBytes: number | null;
  /** What the running commands declared together once this one was admitted. */
  runningReservedBytes: number | null;
  /**
   * How long the command waited for the memory it declares, from the measurement that first found
   * it not fitting beside the running commands to its start; zero when it fitted at once. Waiting
   * for a command that runs alone to end is not counted: that is the order of the commands, not a
   * shortage of memory.
   */
  waitedMs: number;
  measured: LocalMemoryMeasurement;
}

/**
 * The admission as the sentence an operator reads. `not-enforced` in the record means that the
 * admission is a check made on this machine before the command starts, and that no memory limit
 * is placed on the command; the sentence says so in those words.
 */
export function describeLocalBuildMemoryAdmission(
  record: LocalBuildMemoryAdmissionRecord,
): string {
  const { measured } = record;
  const room =
    measured.cgroup.status === 'limited' &&
    measured.availableMemoryBytes < measured.hostAvailableMemoryBytes
      ? `${gibibytes(measured.availableMemoryBytes)} available in ${measured.cgroup.path} (machine ${gibibytes(measured.hostAvailableMemoryBytes)})`
      : `${gibibytes(measured.availableMemoryBytes)} available`;
  const admitted =
    record.requestedBytes === null
      ? 'runs alone: it declares no memory'
      : record.localMemoryAdmission === 'alone-in-node-run'
        ? `runs alone in the node's run place: it declares ${gibibytes(record.requestedBytes)}, more than the room left beside the run that started it, and the place's scope bounds it`
        : `admitted for ${gibibytes(record.requestedBytes)}${record.runningReservedBytes !== null && record.runningReservedBytes > record.requestedBytes ? ` (running commands reserve ${gibibytes(record.runningReservedBytes)} together)` : ''}`;
  const waited =
    record.waitedMs === 0
      ? ''
      : ` after waiting ${record.waitedMs < 1000 ? `${record.waitedMs} ms` : `${(record.waitedMs / 1000).toFixed(1)} s`} for memory to free`;
  return `→ build memory: ${record.command} ${admitted}${waited}; ${room}. A check on this machine before it starts, not a limit placed on it`;
}

/**
 * The release log keeps every admission; the operator reads one only when it decided something.
 * A command admitted at once was decided by nothing, and a line before each command buries the
 * stages the commands run in. A command that waited for memory is the one an operator asks about,
 * and a refusal is an error of its own.
 */
function reportLocalBuildMemoryAdmission(record: LocalBuildMemoryAdmissionRecord): void {
  const text = JSON.stringify(record);
  if (record.waitedMs > 0 || record.localMemoryAdmission === 'alone-in-node-run')
    recordEngineEvidence(text, describeLocalBuildMemoryAdmission(record));
  else activeStageLog()?.evidence(text);
}

interface PendingCommand {
  requiredBytes: number | null;
  /** When a measurement found the command's memory not fitting, while it still waits for it. */
  waitingSince: number | null;
  /** The time waited for memory in earlier spells, ended by a wait for a command's turn. */
  waitedForMemoryMs: number;
  /** Whether pausing declared release-memory stands was already attempted for this command. */
  reclaimAttempted: boolean;
  input: StageOperatorInput;
  execute(input: StageOperatorInput): Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
  signal?: AbortSignal;
  detach(): void;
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

/**
 * What the running commands hold. A measurement taken while they run already misses the memory
 * they have claimed and still shows the memory they declared and have not claimed yet, so the room
 * for the next command is the smaller of two readings: the room measured when nothing ran, less
 * every running declaration, and the room measured now.
 *
 * This holds while the running commands are what takes memory after the idle reading. Memory
 * another process of the machine takes before a running command has claimed its own is counted
 * by neither reading, so the admission can exceed the room by that much: it is a check before a
 * command starts, not a limit placed on it, and the record says so.
 */
interface RunningLedger {
  count: number;
  reservedBytes: number;
  /** A command that declares no memory runs alone: nothing starts beside it. */
  exclusive: boolean;
  /** The measurement taken when nothing was running. */
  idle: LocalMemoryMeasurement | null;
}

function roomBeside(ledger: RunningLedger, measured: LocalMemoryMeasurement): number {
  const idle = ledger.idle ?? measured;
  return Math.max(
    0,
    Math.min(
      idle.availableMemoryBytes - ledger.reservedBytes,
      measured.availableMemoryBytes,
    ),
  );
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

async function tryReclaimIdleHeadroom(input: {
  pending: PendingCommand[];
  owed: PendingCommand | null;
  measured: LocalMemoryMeasurement;
  reclaimMemory: NonNullable<
    Parameters<typeof createLocalBuildMemoryAdmission>[0]
  >['reclaimMemory'];
  clearOwed: (request: PendingCommand) => void;
}): Promise<'reclaimed' | 'error' | 'none'> {
  if (!input.reclaimMemory) return 'none';
  const candidate =
    input.owed && input.pending.includes(input.owed)
      ? input.owed
      : (input.pending[0] ?? null);
  if (
    candidate === null ||
    candidate.signal?.aborted ||
    candidate.reclaimAttempted ||
    candidate.requiredBytes === null ||
    candidate.requiredBytes <= input.measured.availableMemoryBytes
  ) {
    return 'none';
  }
  candidate.reclaimAttempted = true;
  try {
    const reclaimed = await input.reclaimMemory({
      requiredBytes: candidate.requiredBytes,
      measured: input.measured,
      ...(candidate.signal ? { signal: candidate.signal } : {}),
    });
    return reclaimed ? 'reclaimed' : 'none';
  } catch (error) {
    const index = input.pending.indexOf(candidate);
    if (index >= 0) {
      input.pending.splice(index, 1);
      input.clearOwed(candidate);
      candidate.detach();
      candidate.reject(error);
    }
    return 'error';
  }
}

/**
 * Admit each command as soon as its declared memory fits beside the running ones, measuring
 * when a command arrives and when one ends.
 *
 * Every waiting command is considered, not only the oldest: one that fits starts, one that does
 * not waits. The oldest command that did not fit is then owed the memory that frees: later
 * commands may pass it in the measurement that found it waiting and in no later one, so its
 * wait is bounded by the commands already running. A command is refused only when it does not
 * fit while nothing runs, and inside a node's run place only when it does not fit the place
 * (`nodeRunPlace`).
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
     * insufficient memory (for example pausing `release-memory.json` stands). Returns `true`
     * when memory was reclaimed and admission should re-measure; `false` proceeds to refusal.
     */
    reclaimMemory?: (input: {
      requiredBytes: number;
      measured: LocalMemoryMeasurement;
      signal?: AbortSignal;
    }) => Promise<boolean>;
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
    alone = false,
  ): void {
    pending.splice(pending.indexOf(request), 1);
    if (owed === request) owed = null;
    ledger.count += 1;
    ledger.reservedBytes += request.requiredBytes ?? 0;
    ledger.exclusive = request.requiredBytes === null || alone;
    const runningReservedBytes = ledger.reservedBytes;
    const waited =
      request.waitedForMemoryMs +
      (request.waitingSince === null ? 0 : performance.now() - request.waitingSince);
    const waitedMs = waited > 0 ? Math.max(1, Math.round(waited)) : 0;
    void (async () => {
      request.detach();
      try {
        request.signal?.throwIfAborted();
        report({
          buildResources: 'not-enforced',
          reason: 'non-transferable-local-check',
          localMemoryAdmission:
            request.requiredBytes === null
              ? 'exclusive-unbudgeted'
              : alone
                ? 'alone-in-node-run'
                : 'admitted',
          command: request.input.command,
          requestedBytes: request.requiredBytes,
          runningReservedBytes:
            request.requiredBytes === null ? null : runningReservedBytes,
          waitedMs,
          measured,
        });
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
    if (
      place !== null &&
      (place.memoryLimitBytes === null || request.requiredBytes <= place.memoryLimitBytes)
    ) {
      start(request, measured, true);
      return 'started';
    }
    refuse(request, measured);
    return 'refused';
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
