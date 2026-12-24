import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing, orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { sliceCgroupPath } from './envelope.ts';

/** The file beside `run-envelope.json` that says what counts as heavy outside the queue. */
export const OUTSIDE_QUEUE_POLICY_FILE = 'outside-queue.json';

/**
 * What a node calls heavy work outside its run queue.
 *
 * A file of its own beside `run-envelope.json`, not a field in it: every DevKit installed on the
 * node reads the envelope with a strict schema, and a key an older reader does not know would make
 * its runs refuse the whole policy.
 */
export const OutsideQueuePolicySchema = z.strictObject({
  schema: z.literal('node-outside-queue/v1'),
  /**
   * CPU one cgroup outside the queue uses over the window before it is named; 100 is one core. On a
   * node whose queue has no cgroups (macOS) it is the CPU of one build with everything it started, and
   * it goes down with the share each process gets while there is more work than cores.
   */
  cpuPercent: z.number().int().min(1),
  /** Memory one cgroup or build outside the queue holds before it is named, when declared. */
  memoryMb: z.number().int().min(1).optional(),
  windowSeconds: z.number().int().min(1).max(60),
  /**
   * Cgroups the node runs on purpose and counts apart, as path prefixes: its own DEV stands, which
   * run admission pauses for memory, are residents rather than work started beside the queue.
   */
  exemptCgroups: z.array(z.string().min(1)).optional(),
});
export type OutsideQueuePolicy = z.infer<typeof OutsideQueuePolicySchema>;

export async function readOutsideQueuePolicy(
  policyDirectory: string,
): Promise<OutsideQueuePolicy | null> {
  const file = path.join(policyDirectory, OUTSIDE_QUEUE_POLICY_FILE);
  const raw = await orNullWhenAbsent(() => readFile(file, 'utf8'));
  if (raw === null) return null;
  const parsed = OutsideQueuePolicySchema.safeParse(JSON.parse(raw));
  if (!parsed.success)
    throw new Error(
      `outside-queue-policy-unreadable: ${file} is not a node-outside-queue/v1 document: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
        .join('; ')}`,
    );
  return parsed.data;
}

const OutsideQueueFindingSchema = z.strictObject({
  /**
   * The cgroup, relative to the hierarchy root: an agent session, a service, a user session.
   * `null` on a node whose queue has no cgroups, where the work is named by `build`.
   */
  cgroup: z.string().min(1).nullable(),
  /** The command that started the build, on a node whose queue has no cgroups; otherwise `null`. */
  build: z
    .strictObject({ pid: z.number().int().positive(), command: z.string() })
    .nullable(),
  cpuPercent: z.number().int().nonnegative(),
  memoryBytes: z.number().int().nonnegative().nullable(),
  /** Its busiest processes over the window, busiest first. */
  processes: z.array(
    z.strictObject({
      pid: z.number().int().positive(),
      cpuPercent: z.number().int().nonnegative(),
      command: z.string(),
    }),
  ),
});
/** Heavy work outside the queue as it was measured, before anyone asked whose it is. */
export type OutsideQueueFinding = z.infer<typeof OutsideQueueFindingSchema>;

export const OutsideQueueEntrySchema = z.strictObject({
  /** The project whose directory the work runs in, or `null` when no passport names one. */
  project: z.string().min(1).nullable(),
  /** The directory it runs in, or `null` when the process ended or may not be asked. */
  directory: z.string().min(1).nullable(),
  ...OutsideQueueFindingSchema.shape,
});
export type OutsideQueueEntry = z.infer<typeof OutsideQueueEntrySchema>;

/** Processes one finding names. */
export const NAMED_PROCESSES = 3;
/** A command line is named, not reproduced. */
export const COMMAND_CHARACTERS = 160;
/** `/proc/<pid>/stat` counts CPU in clock ticks; Linux exposes 100 per second to user space. */
const CLOCK_TICKS_PER_SECOND = 100;
/** Deep enough for user sessions (`user.slice/user-0.slice/session-1.scope`) and service trees. */
const MAX_DEPTH = 6;

/**
 * Heavy work on this node that holds no place in its run queue.
 *
 * The queue counts what entered it, and a run inside it learns about anything else only as its own
 * timeouts: measured on a shared node, a gate red on one native test while the session that
 * started it ran thirty repetitions of another test and a 46-file probe beside it, unseen by both.
 * The kernel already keeps the account per cgroup, and every agent session, service and login has
 * one, so the question is two reads of `cpu.stat` a window apart. Runs are excluded by their
 * scope (`devkit-run-*.scope` in the placement slice), and so are the build slices DevKit opens
 * for them (`devkitbuild*.slice`).
 */
export async function measureOutsideQueue(input: {
  policy: OutsideQueuePolicy;
  /** The placement slice of the node's runs. */
  slice: string;
  cgroupRoot?: string;
  procRoot?: string;
  wait?: (milliseconds: number) => Promise<void>;
  /** Reads one cgroup file; the kernel's cgroupfs unless a test stands in for it. */
  readCgroupFile?: (file: string) => Promise<string>;
}): Promise<OutsideQueueFinding[]> {
  const cgroupRoot = input.cgroupRoot ?? '/sys/fs/cgroup';
  const procRoot = input.procRoot ?? '/proc';
  const read = input.readCgroupFile ?? ((file: string) => readFile(file, 'utf8'));
  const queue = new RegExp(
    `^${sliceCgroupPath(input.slice).replaceAll('.', '\\.')}/devkit-run-[0-9a-f]{12}\\.scope(?:/|$)`,
  );
  const exempt = input.policy.exemptCgroups ?? [];
  const outside = (await populatedCgroups(cgroupRoot, read)).filter(
    (cgroup) =>
      !queue.test(cgroup) &&
      !/^devkitbuild[0-9a-f]+\.slice(?:\/|$)/.test(cgroup) &&
      !exempt.some((prefix) => cgroup === prefix || cgroup.startsWith(`${prefix}/`)),
  );
  const before = await sample(cgroupRoot, procRoot, outside, read);
  const windowMs = input.policy.windowSeconds * 1000;
  await (input.wait ?? Bun.sleep)(windowMs);
  const after = await sample(cgroupRoot, procRoot, outside, read);
  const found: (OutsideQueueFinding & { cgroup: string })[] = [];
  for (const cgroup of outside) {
    const first = before.get(cgroup);
    const last = after.get(cgroup);
    if (!first || !last) continue;
    const cpuPercent = Math.round(
      ((last.usageUsec - first.usageUsec) / (windowMs * 1000)) * 100,
    );
    const memoryHeavy =
      input.policy.memoryMb !== undefined &&
      last.memoryBytes !== null &&
      last.memoryBytes >= input.policy.memoryMb * 1024 ** 2;
    if (cpuPercent < input.policy.cpuPercent && !memoryHeavy) continue;
    const processes = [...last.processes]
      .flatMap(([pid, now]) => {
        const then = first.processes.get(pid);
        const ticks = now.ticks - (then?.ticks ?? now.ticks);
        return [
          {
            pid,
            cpuPercent: Math.round(
              (ticks / CLOCK_TICKS_PER_SECOND / input.policy.windowSeconds) * 100,
            ),
            command: now.command,
          },
        ];
      })
      .sort((left, right) => right.cpuPercent - left.cpuPercent || left.pid - right.pid)
      .slice(0, NAMED_PROCESSES);
    found.push({
      cgroup,
      build: null,
      cpuPercent,
      memoryBytes: last.memoryBytes,
      processes,
    });
  }
  return found.sort(
    (left, right) =>
      right.cpuPercent - left.cpuPercent || left.cgroup.localeCompare(right.cgroup),
  );
}

/** One line per finding, the way a person reads a node: where, how much, and what. */
export function describeOutsideQueue(entries: readonly OutsideQueueEntry[]): string[] {
  return entries.map((entry) => {
    const memory =
      entry.memoryBytes === null
        ? ''
        : `, ${Math.round(entry.memoryBytes / 1024 ** 2)} MiB`;
    const processes = entry.processes
      .map((process) => `${process.pid} ${process.cpuPercent}% ${process.command}`)
      .join('; ');
    const owner = entry.project ?? entry.directory;
    const work = entry.build
      ? `${entry.build.pid} ${entry.build.command}`
      : (entry.cgroup ?? 'unnamed work');
    return `${owner === null ? '' : `${owner}: `}${work}: ${entry.cpuPercent}% CPU${memory}${processes ? ` — ${processes}` : ''}`;
  });
}

/**
 * A read of a cgroup's file that answers `null` when the cgroup is gone: absent (`ENOENT`), or
 * removed between listing it and reading it, which cgroupfs answers with `ENODEV` — a scope that
 * ended during the walk. Only for cgroup files: elsewhere `ENODEV` names a fault. Every other
 * error is thrown.
 */
async function orNullWhenCgroupGone<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    // tolerates: a cgroup that is gone holds nothing to measure; any other error is thrown.
    if (
      isMissing(error) ||
      (error instanceof Error && 'code' in error && error.code === 'ENODEV')
    )
      return null;
    throw error;
  }
}

/** Every cgroup below the root that holds a process; the root's own are the kernel's threads. */
async function populatedCgroups(
  cgroupRoot: string,
  read: (file: string) => Promise<string>,
): Promise<string[]> {
  const found: string[] = [];
  const visit = async (relative: string, depth: number): Promise<void> => {
    const directory = path.join(cgroupRoot, relative);
    const entries = await orNullWhenCgroupGone(() =>
      readdir(directory, { withFileTypes: true }),
    );
    if (entries === null) return;
    if (relative) {
      const procs = await orNullWhenCgroupGone(() =>
        read(path.join(directory, 'cgroup.procs')),
      );
      if (procs?.trim()) found.push(relative);
    }
    if (depth >= MAX_DEPTH) return;
    for (const entry of entries)
      if (entry.isDirectory())
        await visit(relative ? `${relative}/${entry.name}` : entry.name, depth + 1);
  };
  await visit('', 0);
  return found.sort();
}

interface CgroupSample {
  usageUsec: number;
  memoryBytes: number | null;
  processes: Map<number, { ticks: number; command: string }>;
}

async function sample(
  cgroupRoot: string,
  procRoot: string,
  cgroups: readonly string[],
  read: (file: string) => Promise<string>,
): Promise<Map<string, CgroupSample>> {
  const samples = new Map<string, CgroupSample>();
  for (const cgroup of cgroups) {
    const directory = path.join(cgroupRoot, cgroup);
    const cpu = await orNullWhenCgroupGone(() => read(path.join(directory, 'cpu.stat')));
    const usage = cpu ? /^usage_usec (\d+)$/m.exec(cpu)?.[1] : undefined;
    if (usage === undefined) continue;
    const memory = await orNullWhenCgroupGone(() =>
      read(path.join(directory, 'memory.current')),
    );
    const pids = (
      (await orNullWhenCgroupGone(() => read(path.join(directory, 'cgroup.procs')))) ?? ''
    )
      .split('\n')
      .filter(Boolean)
      .map(Number);
    const processes = new Map<number, { ticks: number; command: string }>();
    for (const pid of pids) {
      const read = await processSample(procRoot, pid);
      if (read) processes.set(pid, read);
    }
    samples.set(cgroup, {
      usageUsec: Number(usage),
      memoryBytes: memory === null ? null : Number(memory.trim()),
      processes,
    });
  }
  return samples;
}

/** CPU ticks and command line of one process, or `null` when it is gone. */
async function processSample(
  procRoot: string,
  pid: number,
): Promise<{ ticks: number; command: string } | null> {
  try {
    const stat = await readFile(path.join(procRoot, String(pid), 'stat'), 'utf8');
    /* The command name in parentheses may hold spaces and parentheses: fields start after the last one. */
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = Number(fields[11]) + Number(fields[12]);
    const cmdline = await readFile(path.join(procRoot, String(pid), 'cmdline'), 'utf8');
    const command = cmdline
      .split('\0')
      .filter(Boolean)
      .join(' ')
      .slice(0, COMMAND_CHARACTERS);
    return { ticks, command };
  } catch (error) {
    /* A process that ended between the listing and this read is not running. */
    if (
      isMissing(error) ||
      (error instanceof Error && 'code' in error && error.code === 'ESRCH')
    )
      return null;
    throw error;
  }
}
