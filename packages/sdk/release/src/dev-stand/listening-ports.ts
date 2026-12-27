import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import {
  listProcessDescriptors,
  readDescriptorTarget,
} from '../../../src/process-descriptors.ts';

const LISTEN_STATE = '0A';
const SOCKET_LINK = /^socket:\[(\d+)\]$/;
const DARWIN_PS_BINARY = '/bin/ps';
const DARWIN_LSOF_BINARY = '/usr/sbin/lsof';
const DARWIN_PORT_PROBE_TIMEOUT_MS = 5_000;
const DARWIN_PORT_PROBE_MAX_BYTES = 4 * 1024 * 1024;
const MAX_PROCESS_TREE_SIZE = 4_096;
const LSOF_TCP_LISTEN_PATTERN =
  /(?:^|\s)TCP\s+(?:\[[^\]]+\]|[^\s:]+):(\d+)\s+\(LISTEN\)\s*$/u;

/** Every listening TCP socket of the node, by inode: its port, over IPv4 and IPv6. */
async function listeningPortsByInode(tableRoot: string): Promise<Map<string, number>> {
  const [v4, v6] = await Promise.all([
    readFile(path.join(tableRoot, 'tcp'), 'utf8'),
    /* A kernel without IPv6 has no table, which says nobody listens over it. */
    readTextOrNull(path.join(tableRoot, 'tcp6')),
  ]);
  const ports = new Map<string, number>();
  for (const table of [v4, v6]) {
    if (table === null) continue;
    for (const line of table.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/);
      const local = fields[1];
      const inode = fields[9];
      if (!local || !inode || inode === '0' || fields[3] !== LISTEN_STATE) continue;
      ports.set(inode, Number.parseInt(local.slice(local.lastIndexOf(':') + 1), 16));
    }
  }
  return ports;
}

/** The processes of a control group and of every group below it. */
async function controlGroupProcesses(directory: string): Promise<number[]> {
  const pids: number[] = [];
  const procs = await readTextOrNull(path.join(directory, 'cgroup.procs'));
  if (procs === null) return pids;
  for (const line of procs.split('\n')) if (/^\d+$/.test(line)) pids.push(Number(line));
  for (const entry of await readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory())
      pids.push(...(await controlGroupProcesses(path.join(directory, entry.name))));
  return pids;
}

/**
 * The TCP ports the processes of a unit's control group listen on, read from the kernel's own
 * tables: which sockets listen, and which of them a process of the group holds. A process that
 * ends while it is read is passed over; a group that is gone has no ports. `null` when the kernel
 * does not show the sockets of a process to this account, as in a container without
 * `CAP_SYS_PTRACE`: that is not the answer that it listens on none.
 */
export async function readControlGroupListeningPorts(
  controlGroup: string,
  roots: { cgroupRoot?: string; netRoot?: string } = {},
  descriptorsOf: typeof listProcessDescriptors = listProcessDescriptors,
): Promise<number[] | null> {
  const directory = path.join(roots.cgroupRoot ?? '/sys/fs/cgroup', controlGroup);
  const [pids, byInode] = await Promise.all([
    controlGroupProcesses(directory),
    listeningPortsByInode(roots.netRoot ?? '/proc/net'),
  ]);
  const ports = new Set<number>();
  for (const pid of pids) {
    const descriptors = await descriptorsOf(pid);
    if (descriptors.state === 'refused') return null;
    if (descriptors.state !== 'read') continue;
    for (const descriptor of descriptors.value) {
      const target = await readDescriptorTarget(pid, descriptor);
      if (target.state === 'refused') return null;
      if (target.state !== 'read') continue;
      const inode = SOCKET_LINK.exec(target.value)?.[1];
      const port = inode === undefined ? undefined : byInode.get(inode);
      if (port !== undefined) ports.add(port);
    }
  }
  return [...ports].sort((left, right) => left - right);
}

function collectDarwinProcessTreePids(rootPid: number, psTable: string): number[] {
  const present = new Set<number>();
  const childrenByParent = new Map<number, number[]>();
  for (const line of psTable.split('\n')) {
    const parts = line.trim().split(/\s+/u);
    if (parts.length < 2) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(ppid) ||
      ppid < 0
    ) {
      continue;
    }
    present.add(pid);
    const existing = childrenByParent.get(ppid);
    if (existing !== undefined) {
      existing.push(pid);
    } else {
      childrenByParent.set(ppid, [pid]);
    }
  }
  if (!present.has(rootPid)) return [];
  const visited = new Set<number>([rootPid]);
  const queue: number[] = [rootPid];
  for (
    let index = 0;
    index < queue.length && visited.size < MAX_PROCESS_TREE_SIZE;
    index += 1
  ) {
    const current = queue[index];
    if (current === undefined) continue;
    for (const child of childrenByParent.get(current) ?? []) {
      if (visited.has(child)) continue;
      visited.add(child);
      queue.push(child);
      if (visited.size >= MAX_PROCESS_TREE_SIZE) break;
    }
  }
  return [...visited].sort((left, right) => left - right);
}

/** Parse listening TCP port numbers from `lsof -nP -a -p <pids> -iTCP -sTCP:LISTEN` output. */
export function parseLsofListeningPorts(stdout: string): number[] {
  const ports = new Set<number>();
  for (const line of stdout.split('\n')) {
    const match = LSOF_TCP_LISTEN_PATTERN.exec(line.trim());
    if (match?.[1] === undefined) continue;
    const port = Number(match[1]);
    if (Number.isSafeInteger(port) && port >= 1 && port <= 65_535) {
      ports.add(port);
    }
  }
  return [...ports].sort((left, right) => left - right);
}

/**
 * The TCP ports a macOS process tree rooted at `rootPid` listens on, read via `ps` + `lsof`.
 * Returns `[]` when the process tree has already exited or listens on no TCP sockets, and `null`
 * when either program did not answer.
 */
export async function readProcessTreeListeningPortsDarwin(
  rootPid: number,
  options?: {
    readonly readPsTable?: () => Promise<string>;
    readonly runLsof?: (
      pids: readonly number[],
    ) => Promise<{ readonly exitCode: number | null; readonly stdout: string }>;
  },
): Promise<number[] | null> {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return [];
  let psTable: string;
  try {
    if (options?.readPsTable !== undefined) {
      psTable = await options.readPsTable();
    } else {
      const outcome = await runFiniteCommand({
        argv: [DARWIN_PS_BINARY, '-axo', 'pid=,ppid='],
        environment: ambientEnvironmentWithoutInspector(),
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: DARWIN_PORT_PROBE_MAX_BYTES } },
        timeoutMs: DARWIN_PORT_PROBE_TIMEOUT_MS,
      });
      if (outcome.exitCode !== 0) return null;
      psTable = commandText(outcome, 'stdout', { trim: false, invalid: 'replace' });
    }
  } catch {
    // tolerates: `ps` failed or timed out, so nothing is known of the tree.
    return null;
  }

  const pids = collectDarwinProcessTreePids(rootPid, psTable);
  if (pids.length === 0) return [];

  let lsofStdout: string;
  try {
    if (options?.runLsof !== undefined) {
      const result = await options.runLsof(pids);
      lsofStdout = result.stdout;
    } else {
      const outcome = await runFiniteCommand({
        argv: [
          DARWIN_LSOF_BINARY,
          '-nP',
          '-a',
          '-p',
          pids.join(','),
          '-iTCP',
          '-sTCP:LISTEN',
        ],
        environment: ambientEnvironmentWithoutInspector(),
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: DARWIN_PORT_PROBE_MAX_BYTES } },
        timeoutMs: DARWIN_PORT_PROBE_TIMEOUT_MS,
      });
      lsofStdout = commandText(outcome, 'stdout', { trim: false, invalid: 'replace' });
    }
  } catch {
    // tolerates: `lsof` failed or timed out, so nothing is known of the ports.
    return null;
  }
  if (lsofStdout.trim().length === 0) return [];
  return parseLsofListeningPorts(lsofStdout);
}
