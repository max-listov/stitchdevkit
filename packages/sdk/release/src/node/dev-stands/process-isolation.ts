import {
  type observeProcessInstance,
  type ProcessInstance,
  probeProcessOwner,
} from 'stitchkit/process';
import { readTextOrNull } from '../../../../src/index.ts';
import {
  listProcessIds,
  procStatExited,
  procStatProcessGroup,
  procStatStartTime,
} from '../../system/proc-fs.ts';

export interface LinuxProcessEntry {
  pid: number;
  parentPid: number;
  processGroupId: number;
  startTime: string;
  exited: boolean;
}

export interface IsolatedProcessGroup {
  pgid: number;
  members: ReadonlyArray<{ pid: number; startTime: string }>;
}

export interface PidfileControlDeps {
  platform?: NodeJS.Platform;
  ownPid?: number;
  readProcessTable?: () => Promise<LinuxProcessEntry[] | null>;
  observeInstance?: typeof observeProcessInstance;
  probeOwner?: typeof probeProcessOwner;
  signal?: (target: number, signal: NodeJS.Signals) => boolean;
  sleep?: (ms: number) => Promise<void>;
  expectedInstance?: ProcessInstance;
}

function parseLinuxStat(pid: number, raw: string): LinuxProcessEntry | null {
  const closeParen = raw.lastIndexOf(')');
  if (closeParen < 0 || !raw.startsWith(`${pid} (`)) return null;
  const fields = raw.slice(closeParen + 2).split(' ');
  const parentPid = Number(fields[1]);
  const processGroupId = Number(procStatProcessGroup(raw));
  const startTime = procStatStartTime(raw);
  if (
    !Number.isSafeInteger(parentPid) ||
    !Number.isSafeInteger(processGroupId) ||
    !startTime
  ) {
    return null;
  }
  return {
    pid,
    parentPid,
    processGroupId,
    startTime,
    exited: procStatExited(raw),
  };
}

/** Reads Linux `/proc` process table; returns `null` when unavailable or incomplete (fail-closed). */
export async function readLinuxProcessTable(): Promise<LinuxProcessEntry[] | null> {
  if (process.platform !== 'linux') return null;
  let pids: string[];
  try {
    pids = await listProcessIds();
  } catch {
    // tolerates: unreadable /proc directory; caller fails closed without process group isolation.
    return null;
  }
  const entries: LinuxProcessEntry[] = [];
  for (const id of pids) {
    const pid = Number(id);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    let raw: string | null;
    try {
      raw = await readTextOrNull(`/proc/${pid}/stat`);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
        continue;
      }
      return null;
    }
    if (!raw) continue;
    const parsed = parseLinuxStat(pid, raw);
    if (parsed) entries.push(parsed);
  }
  return entries;
}

async function readSingleLinuxStat(
  pid: number,
  deps: PidfileControlDeps,
): Promise<LinuxProcessEntry | null> {
  if (deps.readProcessTable) {
    const table = await deps.readProcessTable();
    return table?.find((entry) => entry.pid === pid) ?? null;
  }
  if ((deps.platform ?? process.platform) !== 'linux') return null;
  try {
    const raw = await readTextOrNull(`/proc/${pid}/stat`);
    return raw ? parseLinuxStat(pid, raw) : null;
  } catch {
    // tolerates: unreadable /proc/<pid>/stat entry under permissions or exit race.
    return null;
  }
}

/** Whether a single PID is currently running (not absent, zombie or dead). */
export async function isPidAlive(
  pid: number,
  deps: PidfileControlDeps = {},
): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  if (platform === 'linux') {
    const entry = await readSingleLinuxStat(pid, deps);
    return entry !== null && !entry.exited;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
      return false;
    }
    return true;
  }
}

/**
 * Returns the process group for `pid` ONLY when `pid` is its own process-group leader
 * (`pgid === pid`), distinct from our own process/group, AND every live member of that
 * process group belongs to `pid`'s descendant tree (no foreign group members).
 */
export async function readIsolatedProcessGroup(
  pid: number,
  deps: PidfileControlDeps = {},
): Promise<IsolatedProcessGroup | null> {
  const platform = deps.platform ?? process.platform;
  const ownPid = deps.ownPid ?? process.pid;
  if (platform !== 'linux' || pid <= 1 || pid === ownPid) return null;
  const table = await (deps.readProcessTable ?? readLinuxProcessTable)();
  if (!table) return null;
  const leader = table.find((entry) => entry.pid === pid && !entry.exited);
  if (!leader || leader.processGroupId !== pid) return null;
  const ownEntry = table.find((entry) => entry.pid === ownPid);
  if (ownEntry && ownEntry.processGroupId === pid) return null;

  const descendants = new Set<number>([pid]);
  let previousSize = 0;
  while (previousSize !== descendants.size) {
    previousSize = descendants.size;
    for (const entry of table) {
      if (descendants.has(entry.parentPid)) descendants.add(entry.pid);
    }
  }
  const hasForeignMember = table.some(
    (entry) =>
      !entry.exited && entry.processGroupId === pid && !descendants.has(entry.pid),
  );
  if (hasForeignMember) return null;

  const members = table
    .filter((entry) => !entry.exited && entry.processGroupId === pid)
    .map((entry) => ({ pid: entry.pid, startTime: entry.startTime }));
  return { pgid: pid, members };
}

/** Live members of a previously captured isolated group that still have the same kernel start time. */
export async function findLivingIsolatedMembers(
  group: IsolatedProcessGroup,
  deps: PidfileControlDeps = {},
): Promise<Array<{ pid: number; startTime: string }>> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return [];
  const table = await (deps.readProcessTable ?? readLinuxProcessTable)();
  if (!table) return [...group.members];
  const byPid = new Map<number, LinuxProcessEntry>(
    table.map((entry) => [entry.pid, entry]),
  );
  const living: Array<{ pid: number; startTime: string }> = [];
  for (const member of group.members) {
    const current = byPid.get(member.pid);
    if (current && !current.exited && current.startTime === member.startTime) {
      living.push(member);
    }
  }
  return living;
}

/**
 * Checks whether a tracked process (with optional `ProcessInstance` and isolated group) is still alive.
 * A reused PID or different boot proves the original process is gone rather than still alive.
 */
export async function isTrackedProcessAlive(
  tracked: {
    pid: number;
    instance: ProcessInstance | null;
    isolatedGroup: IsolatedProcessGroup | null;
  },
  deps: PidfileControlDeps = {},
): Promise<boolean> {
  const probeOwner = deps.probeOwner ?? probeProcessOwner;
  let leaderAlive: boolean;
  if (tracked.instance) {
    const ownership = await probeOwner(tracked.pid, tracked.instance);
    if (
      ownership.identity === 'pid-gone' ||
      ownership.identity === 'reused-pid' ||
      ownership.identity === 'different-boot' ||
      ownership.liveness === 'gone'
    ) {
      leaderAlive = false;
    } else {
      leaderAlive = await isPidAlive(tracked.pid, deps);
    }
  } else {
    leaderAlive = await isPidAlive(tracked.pid, deps);
  }
  if (leaderAlive) return true;
  if (!tracked.isolatedGroup) return false;
  const remaining = await findLivingIsolatedMembers(tracked.isolatedGroup, deps);
  return remaining.some((member) => member.pid !== tracked.pid);
}
