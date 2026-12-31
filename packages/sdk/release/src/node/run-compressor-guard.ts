import { errorRecordText } from '../engine/error-record.ts';
import { withAdmissionLock } from '../run/admission-lock.ts';
import { readRunAdmissions } from '../run/admission-registry.ts';
import {
  describeCompressor,
  readCompressorState,
  STOP_FROM,
  STOP_GAP_MS,
  writeCompressorState,
} from '../run/compressor-hold.ts';
import { probeRunHolderLease } from '../run/queue-lease.ts';
import { measureCompressorShare } from '../system/compressor-segments.ts';
import { type ProcessTable, readProcessTable } from '../system/process-table.ts';
import type { CompressorMeter } from './machine-overload.ts';
import { endProcess, processesBelow } from './run-memory-guard.ts';

/*
 * A Mac whose room for compressed memory ends is stopped by its kernel, with the work of everybody on it. So before
 * that the newest run of the queue is stopped: it has the least to lose, and it is what was added last. Each run
 * looks after itself, because its own process alone can say in its output why it ended.
 */

const LOOK_MS = 1_000;
/** A machine short of memory answers late; the next look asks again. */
const LOCK_WAIT_MS = 2_000;

export interface RunCompressorGuard {
  readonly stop: () => void;
  /** The most of the room that was taken while the run worked; `null` when nothing was measured. */
  readonly most: () => number | null;
  /** How much was taken when the run was stopped for it; `null` for a run that was not. */
  readonly stoppedAt: () => number | null;
}

const NOTHING_TO_GUARD: RunCompressorGuard = {
  stop: () => {},
  most: () => null,
  stoppedAt: () => null,
};

/**
 * Whether it is this run that is stopped now, written down for the others.
 *
 * The newest one is, and `STOP_GAP_MS` after it the next: the memory of a stopped run comes back in seconds, and by
 * one reading all of them would end. A newer run that has no such guard, one of an earlier DevKit, is passed over
 * after the same time.
 */
async function takesTheStop(
  run: { stateRoot: string; admissionId: string },
  since: number,
  now: number,
): Promise<boolean> {
  const { stateRoot, admissionId } = run;
  return await withAdmissionLock({ stateRoot, waitMs: LOCK_WAIT_MS }, async () => {
    const { admissions } = await readRunAdmissions(stateRoot);
    const leases = await Promise.all(
      admissions.map((entry) => probeRunHolderLease(stateRoot, entry.admissionId)),
    );
    const newestFirst = admissions
      .filter((_, index) => leases[index] !== 'released')
      .map(({ admissionId: id, admittedAt }, index) => ({ id, index, admittedAt }))
      .sort(
        (left, right) =>
          Date.parse(right.admittedAt) - Date.parse(left.admittedAt) ||
          right.index - left.index,
      );
    const newer = newestFirst.findIndex(({ id }) => id === admissionId);
    if (newer < 0 || now - since < newer * STOP_GAP_MS) return false;
    const state = await readCompressorState(stateRoot);
    /* A stop in the future is a clock that was set back, and holds nobody. */
    const sinceStop = state.stoppedAt === null ? null : now - state.stoppedAt;
    if (sinceStop !== null && sinceStop >= 0 && sinceStop < STOP_GAP_MS) return false;
    await writeCompressorState(stateRoot, { ...state, stoppedAt: now });
    return true;
  });
}

/**
 * Look once a second at the room for compressed memory, and end everything below `root` when it is this run that has
 * to go. `root` itself goes on and says why; what it starts after that is ended too. Without a queue, and on a machine
 * without this figure, nothing is guarded.
 */
export function guardCompressor(input: {
  /** The place of the run in the queue of the machine. */
  run: { stateRoot: string; admissionId: string } | null;
  root: number;
  report: (line: string) => void;
  measure?: CompressorMeter | undefined;
  readTable?: (() => Promise<ProcessTable>) | undefined;
  now?: () => number;
}): RunCompressorGuard {
  const { run, root, report } = input;
  const { measure = measureCompressorShare, readTable = readProcessTable } = input;
  const now = input.now ?? Date.now;
  if (run === null) return NOTHING_TO_GUARD;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isOver = false;
  let most: number | null = null;
  let stoppedAt: number | null = null;
  /** Since when the share is at the limit without a break. */
  let since: number | null = null;
  const end = async (): Promise<void> => {
    const below = processesBelow(await readTable(), root);
    if (!isOver) for (const { pid } of below) endProcess(pid);
  };
  const look = async (): Promise<void> => {
    if (stoppedAt !== null) return await end();
    const share = await measure();
    if (isOver) return;
    if (share === null) {
      isOver = true;
      return;
    }
    most = Math.max(most ?? 0, share);
    if (share < STOP_FROM) {
      since = null;
      return;
    }
    since ??= now();
    if (!(await takesTheStop(run, since, now())) || isOver) return;
    stoppedAt = share;
    report(
      `run-compressed-memory-exhausted: the run was stopped, because it is the newest one and the machine is about to run out of compressed memory: ${describeCompressor(share)}. Its work did not fail: start it again when the machine has room`,
    );
    await end();
  };
  let isFailureSaid = false;
  const failed = (error: unknown): void => {
    if (!isFailureSaid && !isOver)
      report(
        `→ the room for compressed memory is not guarded until it can be read: ${errorRecordText(error)}`,
      );
    isFailureSaid = true;
  };
  const again = (): void => {
    timer = setTimeout(() => {
      void look()
        .catch(failed)
        .then(() => {
          if (!isOver) again();
        });
    }, LOOK_MS);
    timer.unref();
  };
  again();
  return {
    stop: () => {
      isOver = true;
      clearTimeout(timer);
    },
    most: () => most,
    stoppedAt: () => stoppedAt,
  };
}
