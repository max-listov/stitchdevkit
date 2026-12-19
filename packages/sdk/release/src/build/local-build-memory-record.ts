import { activeStageLog, recordEngineEvidence } from '../engine/stage-log.ts';
import { gibibytes } from '../terminal/gibibytes.ts';
import type { LocalMemoryMeasurement } from './local-build-memory.ts';
import type { LocalMemoryAdmissionMode } from './local-memory-admission-mode.ts';

/** What one local build command was admitted with; the release log keeps it whole. */
export interface LocalBuildMemoryAdmissionRecord {
  buildResources: 'not-enforced';
  reason: 'non-transferable-local-check';
  localMemoryAdmission: LocalMemoryAdmissionMode;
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
        : record.localMemoryAdmission === 'alone-short-of-memory'
          ? `runs alone: it declares ${gibibytes(record.requestedBytes)}, more than this machine has free with nothing else running`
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
export function reportLocalBuildMemoryAdmission(
  record: LocalBuildMemoryAdmissionRecord,
): void {
  const text = JSON.stringify(record);
  if (
    record.waitedMs > 0 ||
    record.localMemoryAdmission === 'alone-in-node-run' ||
    record.localMemoryAdmission === 'alone-short-of-memory'
  )
    recordEngineEvidence(text, describeLocalBuildMemoryAdmission(record));
  else activeStageLog()?.evidence(text);
}
