import type { StageOperatorInput } from '../engine/command.ts';
import type { LocalMemoryMeasurement } from './local-build-memory.ts';

export interface PendingCommand {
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
export interface RunningLedger {
  count: number;
  reservedBytes: number;
  /** A command that declares no memory runs alone: nothing starts beside it. */
  exclusive: boolean;
  /** The measurement taken when nothing was running. */
  idle: LocalMemoryMeasurement | null;
}

export function roomBeside(
  ledger: RunningLedger,
  measured: LocalMemoryMeasurement,
): number {
  const idle = ledger.idle ?? measured;
  return Math.max(
    0,
    Math.min(
      idle.availableMemoryBytes - ledger.reservedBytes,
      measured.availableMemoryBytes,
    ),
  );
}

/** Frees memory before an idle command is refused; `true` when memory was reclaimed. */
export type LocalBuildMemoryReclaim = (input: {
  requiredBytes: number;
  measured: LocalMemoryMeasurement;
  signal?: AbortSignal;
}) => Promise<boolean>;

export async function tryReclaimIdleHeadroom(input: {
  pending: PendingCommand[];
  owed: PendingCommand | null;
  measured: LocalMemoryMeasurement;
  reclaimMemory: LocalBuildMemoryReclaim;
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
