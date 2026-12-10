import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import {
  listProcessDescriptors,
  readDescriptorTarget,
} from '../../../src/process-descriptors.ts';

const LISTEN_STATE = '0A';
const SOCKET_LINK = /^socket:\[(\d+)\]$/;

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
 * ends while it is read is passed over; a group that is gone has no ports.
 */
export async function readControlGroupListeningPorts(
  controlGroup: string,
  roots: { cgroupRoot?: string; netRoot?: string } = {},
): Promise<number[]> {
  const directory = path.join(roots.cgroupRoot ?? '/sys/fs/cgroup', controlGroup);
  const [pids, byInode] = await Promise.all([
    controlGroupProcesses(directory),
    listeningPortsByInode(roots.netRoot ?? '/proc/net'),
  ]);
  const ports = new Set<number>();
  for (const pid of pids) {
    const descriptors = await listProcessDescriptors(pid);
    if (descriptors.state !== 'read') continue;
    for (const descriptor of descriptors.value) {
      const target = await readDescriptorTarget(pid, descriptor);
      if (target.state !== 'read') continue;
      const inode = SOCKET_LINK.exec(target.value)?.[1];
      const port = inode === undefined ? undefined : byInode.get(inode);
      if (port !== undefined) ports.add(port);
    }
  }
  return [...ports].sort((left, right) => left - right);
}
