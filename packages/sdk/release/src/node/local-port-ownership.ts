import { readdir, readFile } from 'node:fs/promises';
import {
  listProcessDescriptors,
  readDescriptorTarget,
  readProcess,
  readTextOrNull,
} from '../../../src/index.ts';
import { listProcessIds, procStatProcessGroup } from '../system/proc-fs.ts';

/*
 * A port that answers and a port our process holds are two different facts.
 * `connect` proves only the first, and the difference was measured: two fixture
 * servers orphaned by an interrupted run kept listening on the reservation range,
 * and the next run read a command named `never-ready` as `started`. Everything
 * here answers the second question instead — who holds the listening socket —
 * by reading the kernel's own tables rather than by talking to the port.
 */

const LISTEN_STATE = '0A';
const SOCKET_LINK = /^socket:\[(\d+)\]$/;

function listeningInodes(table: string, port: number): string[] {
  const wanted = port.toString(16).toUpperCase().padStart(4, '0');
  const inodes: string[] = [];
  for (const line of table.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    const local = fields[1];
    const inode = fields[9];
    if (!local || !inode || fields[3] !== LISTEN_STATE) continue;
    /* A listener on any address answers 127.0.0.1, so only the port narrows it. */
    if (local.slice(local.lastIndexOf(':') + 1) !== wanted) continue;
    inodes.push(inode);
  }
  return inodes;
}

/**
 * Every inode of a socket listening on this port, over IPv4 and IPv6 alike.
 *
 * The IPv4 table must be there: without it nothing can be said about any port, and that
 * raises instead of answering "nobody listens". The IPv6 table is missing on a kernel
 * without IPv6, which is an answer (no IPv6 listeners). A table that exists and cannot be
 * read raises either way.
 */
export async function readListeningPortInodes(
  port: number,
  /** Where the kernel's network tables are mounted; a test points it at a fixture. */
  tableRoot = '/proc/net',
): Promise<string[]> {
  const [v4, v6] = await Promise.all([
    readFile(`${tableRoot}/tcp`, 'utf8'),
    readTextOrNull(`${tableRoot}/tcp6`),
  ]);
  const found = new Set<string>();
  for (const table of [v4, v6]) {
    if (table === null) continue;
    for (const inode of listeningInodes(table, port)) found.add(inode);
  }
  return [...found];
}

/**
 * The probe a reservation needs: whether anyone at all is listening. It reads the
 * kernel table instead of binding, because a bind that succeeds has to be undone
 * and the port is free again for whoever races us to it. A table that cannot be read
 * rejects: callers treat a probe that did not answer as a port they may not hand out,
 * never as a free one.
 */
export async function probeLocalPort(
  port: number,
  tableRoot?: string,
): Promise<'free' | 'occupied'> {
  return (await readListeningPortInodes(port, tableRoot)).length === 0
    ? 'free'
    : 'occupied';
}

async function processGroupOf(pid: string): Promise<number | null> {
  const record = await readProcess(() => readFile(`/proc/${pid}/stat`, 'utf8'));
  // A process that left, or one the kernel will not describe to this caller, is in no group we can name.
  if (record.state !== 'read') return null;
  const group = procStatProcessGroup(record.value);
  return group !== undefined && /^\d+$/.test(group) ? Number(group) : null;
}

/**
 * Whether a process of our own group holds one of the inodes. A process that left holds
 * nothing; one the kernel refuses to show us is `unreadable`, because "it holds nothing we
 * could see" is not "it holds nothing".
 */
async function holdsInode(
  pid: string,
  inodes: Set<string>,
): Promise<'yes' | 'no' | 'unreadable'> {
  const listing = await listProcessDescriptors(pid);
  if (listing.state === 'gone') return 'no';
  if (listing.state === 'refused') return 'unreadable';
  for (const descriptor of listing.value) {
    const target = await readDescriptorTarget(pid, descriptor);
    if (target.state === 'refused') return 'unreadable';
    const socket = target.state === 'read' ? SOCKET_LINK.exec(target.value) : null;
    if (socket?.[1] !== undefined && inodes.has(socket[1])) return 'yes';
  }
  return 'no';
}

type ListenerOwnership = 'ours' | 'foreign' | 'absent' | 'unreadable';

/**
 * Who holds the listening socket on this port, relative to a process group we
 * launched. Only the group's own processes are opened, so the cost does not grow
 * with the rest of the machine.
 *
 * An empty process group is `foreign`, not `unreadable`: the command that made
 * this defect visible was `/usr/bin/true`, which exits before the question is
 * asked, and «our group holds nothing» is exactly the answer that matters when
 * the port still answers. Readability is therefore established on this process,
 * which we certainly own, and not on the group under test.
 *
 * `unreadable` stays its own answer for a kernel with `hidepid` or a caller that
 * owns nothing: there the question cannot be asked, and a reader must be told
 * that rather than shown a guess.
 */
export async function classifyListenerOwnership(input: {
  port: number;
  processGroupId: number;
  tableRoot?: string;
}): Promise<ListenerOwnership> {
  let inodes: Set<string>;
  let entries: string[];
  try {
    inodes = new Set(await readListeningPortInodes(input.port, input.tableRoot));
    if (inodes.size === 0) return 'absent';
    [, entries] = await Promise.all([readdir('/proc/self/fd'), listProcessIds()]);
  } catch (cause) {
    console.error(
      'listener-ownership-unreadable: the kernel tables cannot be read',
      cause,
    );
    return 'unreadable';
  }
  let unreadable = false;
  for (const entry of entries) {
    if ((await processGroupOf(entry)) !== input.processGroupId) continue;
    const holds = await holdsInode(entry, inodes);
    if (holds === 'yes') return 'ours';
    if (holds === 'unreadable') unreadable = true;
  }
  return unreadable ? 'unreadable' : 'foreign';
}
