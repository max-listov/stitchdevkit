import { sliceCgroupPath } from '../run/envelope.ts';
import type { RunBudget } from '../run/envelope-contract.ts';
import {
  type CgroupMemoryRoom,
  measureAvailableMemory,
  measureCgroupMemoryRoom,
} from '../system/cgroup-memory.ts';
import { gibibytes } from '../terminal/gibibytes.ts';
import { measureFilesystemCapacity } from './capacity.ts';

/**
 * What the machine has right now, as the release is about to start.
 *
 * A release used to ask the machine nothing. Measured on a shared node,
 * 2026-09-09: the canonical transaction was stopped twice by the supervisor
 * watching system memory, both times on its second line of output, having done
 * nothing. Both times the state happened to be clean — no tag, no worktree —
 * and that was luck, not design: the same death after the tag, or between
 * publication and replication, is unpicked by hand.
 *
 * A run that cannot fit should be refused before it acts, with the numbers that
 * refused it. A run that is killed halfway leaves a question instead.
 */
interface ReleaseHeadroom {
  availableMemoryBytes: number;
  freeDiskBytes: number;
  /** The slice whose limit, not the machine, set the memory figure. */
  memoryLimitedBy?: string;
  /** What the limiting cgroup held when it was read, so a refusal can show its arithmetic. */
  memoryDetail?: SliceMemoryDetail;
}

/** The measured state of the cgroup that set the memory figure. */
type SliceMemoryDetail = Omit<
  Extract<CgroupMemoryRoom, { status: 'limited' }>,
  'status' | 'headroomBytes'
>;

interface ReleaseHeadroomRequirement {
  memoryBytes: number;
  diskBytes: number;
}

export function releaseHeadroomRequirement(
  budget: Pick<RunBudget, 'memoryMb' | 'scratchMb'>,
): ReleaseHeadroomRequirement {
  return {
    memoryBytes: budget.memoryMb * 1_024 * 1_024,
    diskBytes: budget.scratchMb * 1_024 * 1_024,
  };
}

/**
 * The arithmetic behind a memory figure, in the numbers `memory.stat` gave.
 *
 * A refusal that says only "3.00 GiB available" sends the reader to read the cgroup
 * themselves to learn what was counted as droppable — and a figure that was wrong once
 * (page cache the kernel would have dropped, counted as use) was only found by someone doing
 * exactly that by hand. The classes are named so that the next disagreement is read off the
 * message.
 */
function describeMemoryDetail(detail: SliceMemoryDetail): string {
  const r = detail.reclaimable;
  return (
    `${detail.path}: limit ${gibibytes(detail.limitBytes)}, in use ${gibibytes(detail.currentBytes)}, ` +
    `counted as reclaimable ${gibibytes(r.total)} (inactive file ${gibibytes(r.inactiveFile)} + unmapped active file ${gibibytes(r.activeFileUnmapped)} + reclaimable slab ${gibibytes(r.slabReclaimable)} − dirty ${gibibytes(r.dirty)}); ` +
    `not counted: anon ${gibibytes(detail.anonBytes)}, mapped file ${gibibytes(detail.fileMappedBytes)}`
  );
}

/**
 * What a refusal is about: a release, which is refused at its start because it would be stopped
 * halfway, or one heavy run of the node, which waits in the node's line for the memory others hold.
 */
type HeadroomSubject = 'release' | 'run';

const HEADROOM_SUBJECTS: Readonly<Record<HeadroomSubject, string>> = {
  release:
    'release-headroom-insufficient: this machine cannot hold the release — {short}. The gates install dependencies and run the suite before anything is published, so a release that starts here is stopped in the middle rather than refused at the start.',
  run: "run-headroom-insufficient: the node's run budget does not fit now — {short}.",
};

/**
 * Whether the machine can hold this release or run, and what is missing when it cannot.
 *
 * Separated from the measurement because the decision is the part worth pinning:
 * a threshold is only honest if a test can hand it both sides. The refusal names
 * both numbers on purpose — "not enough memory" sends the reader to guess how
 * much, which is the reading their next command has to make anyway. The caller names its
 * `subject`: a test run waiting for memory once said "this machine cannot hold the release".
 */
export function releaseHeadroomRefusal(input: {
  measured: ReleaseHeadroom;
  required: ReleaseHeadroomRequirement;
  subject: HeadroomSubject;
}): string | null {
  const short: string[] = [];
  if (input.measured.availableMemoryBytes < input.required.memoryBytes) {
    short.push(
      `memory: ${gibibytes(input.measured.availableMemoryBytes)} available${input.measured.memoryLimitedBy ? ` in ${input.measured.memoryLimitedBy}` : ''}, ${gibibytes(input.required.memoryBytes)} required${input.measured.memoryDetail ? ` (${describeMemoryDetail(input.measured.memoryDetail)})` : ''}`,
    );
  }
  if (input.measured.freeDiskBytes < input.required.diskBytes) {
    short.push(
      `disk: ${gibibytes(input.measured.freeDiskBytes)} free, ${gibibytes(input.required.diskBytes)} required`,
    );
  }
  if (short.length === 0) return null;
  return HEADROOM_SUBJECTS[input.subject].replace('{short}', short.join('; '));
}

/**
 * What a slice still lets a new run take: the tightest limit on the way up.
 *
 * A node that places runs in a slice shares that slice's `memory.max` with
 * everything else placed there. Measured on a development node, 2026-09-29: the
 * machine had 6.6 GiB available and the release was admitted against a 6 GiB
 * budget, while the slice it ran in had 4 GiB left under its limit — the kernel's
 * memcg killer took the gate's typecheck halfway through. So each cgroup from the
 * slice up is asked for its limit and its use; page cache it can drop
 * (`inactive_file`) is not counted as use, as `MemAvailable` does not count it.
 * The figure comes with the state of the cgroup that set it. `null` when no cgroup on the
 * way sets a limit, or the hierarchy cannot be read.
 */
export async function measureSliceMemory(
  slice: string,
  cgroupRoot = '/sys/fs/cgroup',
  own: string | null = null,
): Promise<({ headroomBytes: number } & SliceMemoryDetail) | null> {
  const result = await measureCgroupMemoryRoom({
    group: `/${sliceCgroupPath(slice)}`,
    cgroupRoot,
    own,
  });
  if (result.status !== 'limited') return null;
  const { status: _status, ...measured } = result;
  return measured;
}

export async function measureReleaseHeadroom(
  root: string,
  options: {
    slice?: string;
    cgroupRoot?: string;
    own?: string | null;
    measureMemory?: typeof measureAvailableMemory;
  } = {},
): Promise<ReleaseHeadroom> {
  const [machine, capacity, room] = await Promise.all([
    (options.measureMemory ?? measureAvailableMemory)(),
    measureFilesystemCapacity(root),
    options.slice === undefined
      ? Promise.resolve(null)
      : measureSliceMemory(options.slice, options.cgroupRoot, options.own ?? null),
  ]);
  if (room !== null && room.headroomBytes < machine && options.slice !== undefined) {
    const { headroomBytes, ...detail } = room;
    return {
      availableMemoryBytes: headroomBytes,
      freeDiskBytes: capacity.freeBytes,
      memoryLimitedBy: options.slice,
      memoryDetail: detail,
    };
  }
  return { availableMemoryBytes: machine, freeDiskBytes: capacity.freeBytes };
}
