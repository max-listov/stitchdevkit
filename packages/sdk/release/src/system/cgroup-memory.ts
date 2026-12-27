import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { freemem } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { isMissing, presenceOf, readTextOrNull } from '../../../src/fs-presence.ts';

/**
 * What the kernel's reclaim can take back from a cgroup, by class, as `memory.stat` states it.
 *
 * Three classes are counted, and each is counted for a reason: page cache that is not mapped
 * by a running process (`inactive_file`, and the part of `active_file` that is not mapped) is
 * dropped when memory is wanted, and so are reclaimable kernel slabs (dentries and inodes of
 * the files a build walks). Dirty and writeback pages are subtracted, because they cannot be
 * dropped until they are written. Everything else is use: anonymous memory, shared memory,
 * unreclaimable slab and the file pages a running binary maps.
 *
 * `active_file` minus `file_mapped` is the conservative reading of "active cache nobody is
 * executing from": mapped pages are spread over both file lists, so subtracting all of them
 * from the active one can only understate what is droppable, never overstate it.
 */
const ReclaimableSchema = z.strictObject({
  inactiveFile: z.number().nonnegative(),
  activeFileUnmapped: z.number().nonnegative(),
  slabReclaimable: z.number().nonnegative(),
  dirty: z.number().nonnegative(),
  /** What is counted: the classes above less `dirty`, never more than the cgroup uses. */
  total: z.number().nonnegative(),
});
type CgroupReclaimable = z.infer<typeof ReclaimableSchema>;

const MemoryRoomSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('limited'),
    headroomBytes: z.number().nonnegative(),
    path: z.string(),
    limitBytes: z.number().nonnegative(),
    currentBytes: z.number().nonnegative(),
    reclaimable: ReclaimableSchema,
    /** What is not reclaimable and says why the headroom is what it is. */
    anonBytes: z.number().nonnegative(),
    fileMappedBytes: z.number().nonnegative(),
  }),
  z.strictObject({ status: z.literal('unlimited') }),
  z.strictObject({
    status: z.literal('unavailable'),
    path: z.string(),
    reason: z.enum(['invalid-path', 'hierarchy-unreadable', 'hierarchy-malformed']),
  }),
]);
export type CgroupMemoryRoom = z.infer<typeof MemoryRoomSchema>;
function bytes(value: string | null | undefined): number | null {
  if (!value || !/^\d+$/.test(value.trim())) return null;
  const number = Number(value.trim());
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/** One `memory.stat` field, or `null` when the file has no such line. */
function statField(stat: string | null | undefined, name: string): number | null {
  return bytes(stat?.match(new RegExp(`^${name} (\\d+)$`, 'm'))?.[1]);
}

/**
 * The reclaimable classes of one cgroup. A class `memory.stat` does not list counts as zero —
 * an older kernel or a namespaced mount that omits a line must make the figure smaller, never
 * larger.
 */
function reclaimableFromStat(
  stat: string | null | undefined,
  currentBytes: number,
): CgroupReclaimable {
  const inactiveFile = statField(stat, 'inactive_file') ?? 0;
  const activeFileUnmapped = Math.max(
    0,
    (statField(stat, 'active_file') ?? 0) - (statField(stat, 'file_mapped') ?? 0),
  );
  const slabReclaimable = statField(stat, 'slab_reclaimable') ?? 0;
  const dirty =
    (statField(stat, 'file_dirty') ?? 0) + (statField(stat, 'file_writeback') ?? 0);
  const total = Math.min(
    currentBytes,
    Math.max(0, inactiveFile + activeFileUnmapped + slabReclaimable - dirty),
  );
  return { inactiveFile, activeFileUnmapped, slabReclaimable, dirty, total };
}
async function counters(directory: string) {
  return Promise.all(
    ['memory.max', 'memory.current', 'memory.stat'].map((name) =>
      readFile(path.join(directory, name), 'utf8').catch((error: unknown) =>
        isMissing(error) ? null : undefined,
      ),
    ),
  );
}
/** What a cgroup uses and reclaim cannot take back; `null` when the kernel does not say. */
export async function measureCgroupUse(
  group: string,
  cgroupRoot = '/sys/fs/cgroup',
): Promise<number | null> {
  const [, current, stat] = await counters(path.join(cgroupRoot, group));
  const used = bytes(current);
  return used === null ? null : Math.max(0, used - reclaimableFromStat(stat, used).total);
}
/** One cgroup hierarchy reader; local residual admission never credits its own use. */
export async function measureCgroupMemoryRoom(input: {
  group: string;
  cgroupRoot?: string;
  includeRoot?: boolean;
  strict?: boolean;
  own?: string | null;
}): Promise<CgroupMemoryRoom> {
  const root = path.resolve(input.cgroupRoot ?? '/sys/fs/cgroup');
  if (
    !input.group.startsWith('/') ||
    input.group.split('/').some((part) => part === '..' || part === '.')
  )
    return { status: 'unavailable', path: input.group, reason: 'invalid-path' };
  let directory = path.join(root, input.group);
  let ownUse = 0;
  if (input.own) {
    const ownDirectory = path.join(root, input.own);
    if (ownDirectory.startsWith(`${directory}/`)) {
      /* The run's own use is measured by the same definition as the slice's, or the two sides subtract different things. */
      ownUse = (await measureCgroupUse(input.own, root)) ?? 0;
    }
  }
  let answer: CgroupMemoryRoom = { status: 'unlimited' };
  while (
    directory === root ? input.includeRoot === true : directory.startsWith(`${root}/`)
  ) {
    const group = directory === root ? '/' : directory.slice(root.length);
    const [max, current, stat] = await counters(directory);
    const limit = max?.trim() === 'max' ? null : bytes(max);
    const used = bytes(current);
    const droppable = statField(stat, 'inactive_file');
    // The real cgroup v2 hierarchy root has no memory.max/current knobs. A
    // namespace mount rooted in a child does; only mountinfo proves the former.
    if (
      directory === root &&
      max === null &&
      current === null &&
      typeof stat === 'string'
    ) {
      const mountRead = await presenceOf(() => readFile('/proc/self/mountinfo', 'utf8'));
      /* Without the mount table nothing proves whether this is the hierarchy root, so no limit is read from it. */
      if (mountRead.status === 'unavailable')
        return { status: 'unavailable', path: group, reason: 'hierarchy-unreadable' };
      const mounts = mountRead.status === 'ok' ? mountRead.value : null;
      if (
        mounts?.split('\n').some((line) => {
          const [metadata, filesystem] = line.split(' - ');
          const fields = metadata?.split(' ');
          return (
            filesystem?.startsWith('cgroup2 ') &&
            fields?.[3] === '/' &&
            fields?.[4] === root
          );
        })
      )
        break;
    }
    if (
      input.strict &&
      (typeof max !== 'string' || typeof current !== 'string' || typeof stat !== 'string')
    )
      return { status: 'unavailable', path: group, reason: 'hierarchy-unreadable' };
    if (
      input.strict &&
      ((limit === null && max?.trim() !== 'max') || used === null || droppable === null)
    )
      return { status: 'unavailable', path: group, reason: 'hierarchy-malformed' };
    if (limit !== null && used !== null) {
      const reclaimable = reclaimableFromStat(stat, used);
      const headroomBytes = Math.max(
        0,
        limit - Math.max(0, used - reclaimable.total - ownUse),
      );
      if (answer.status !== 'limited' || headroomBytes < answer.headroomBytes)
        answer = {
          status: 'limited',
          headroomBytes,
          path: group,
          limitBytes: limit,
          currentBytes: used,
          reclaimable,
          anonBytes: statField(stat, 'anon') ?? 0,
          fileMappedBytes: statField(stat, 'file_mapped') ?? 0,
        };
    }
    if (directory === root) break;
    directory = path.dirname(directory);
  }
  return MemoryRoomSchema.parse(answer);
}

/** This process's cgroup v2 path, `null` where there is none to read. */
export function ownCgroup(): string | null {
  try {
    const line = readFileSync('/proc/self/cgroup', 'utf8')
      .split('\n')
      .find((entry) => entry.startsWith('0::'));
    return line ? line.slice(3) : null;
  } catch {
    // tolerates: an own cgroup that cannot be read is not subtracted, which only shrinks the headroom the caller computes; admission errs toward refusing.
    return null;
  }
}

/**
 * How much memory the machine can actually give, asked of the kernel.
 *
 * `freemem()` answers with memory nobody is using, which on Linux is a small
 * number on a healthy machine: reclaimable page cache is not free by that count
 * and is free in every sense that matters here. `MemAvailable` is the kernel's
 * own estimate of what a new workload can take, which is exactly the question.
 * Darwin has no `/proc/meminfo`, and there `freemem()` is worse than small: it
 * counts only free pages, about 100 MiB on a Mac with 20 GiB of inactive memory,
 * and refused every check on a working machine. Its own accounting, `vm_stat`,
 * says what can be taken: free, inactive and speculative pages. Purgeable pages are not added:
 * XNU keeps them on the active and inactive queues, so they are already counted once. Only a
 * host with neither answers with `freemem()`.
 */
export async function measureAvailableMemory(
  input: { platform?: NodeJS.Platform; vmStat?: () => Promise<string> } = {},
): Promise<number> {
  if ((input.platform ?? process.platform) === 'darwin') {
    const reported = availableFromVmStat(await (input.vmStat ?? readVmStat)());
    if (reported !== null) return reported;
    throw new Error(
      'memory-measurement-unreadable: vm_stat did not report its page counts',
    );
  }
  /* A host without `/proc/meminfo` has no kernel estimate to ask; one that has it and cannot be read raises instead of answering with another measurement. */
  const meminfo = await readTextOrNull('/proc/meminfo');
  const available = meminfo?.match(/^MemAvailable:\s+(\d+) kB$/m);
  return available?.[1] ? Number(available[1]) * 1024 : freemem();
}

async function readVmStat(): Promise<string> {
  const result = await runFiniteCommand({
    argv: ['/usr/bin/vm_stat'],
    environment: { declared: { PATH: '/usr/bin:/bin' } },
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 65_536 } },
    timeoutMs: 5_000,
  });
  if (result.exitCode !== 0)
    throw new Error(`memory-measurement-unreadable: vm_stat exited ${result.exitCode}`);
  return commandText(result, 'stdout', { trim: false });
}

/**
 * What `vm_stat` says a new workload can take: (free + inactive + speculative) pages times the
 * page size it reports, or null when any of them is missing.
 */
export function availableFromVmStat(text: string): number | null {
  const pageSize = /page size of (\d+) bytes/.exec(text)?.[1];
  const counts = ['free', 'inactive', 'speculative'].map(
    (label) => new RegExp(`^Pages ${label}:\\s+(\\d+)\\.$`, 'm').exec(text)?.[1],
  );
  if (!pageSize || counts.some((count) => count === undefined)) return null;
  return counts.reduce((sum, count) => sum + Number(count), 0) * Number(pageSize);
}
