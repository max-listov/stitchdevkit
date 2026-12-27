import { readdir, readFile } from 'node:fs/promises';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import {
  listProcessDescriptors,
  readDescriptorTarget,
  readProcess,
} from '../../../src/process-descriptors.ts';
import { tcpPortIsTaken } from '../../../src/tcp-address-probe.ts';
import { listProcessIds, procStatProcessGroup } from '../system/proc-fs.ts';
import { type DarwinPortCommand, darwinGroupListensOn } from './local-port-darwin.ts';

/*
 * A port that answers and a port our process holds are two different facts.
 * `connect` proves only the first, and the difference was measured: two fixture
 * servers orphaned by an interrupted run kept listening on the reservation range,
 * and the next run read a command named `never-ready` as `started`. Everything
 * here answers the second question instead — who holds the listening socket —
 * without talking to the port: from the kernel's own tables, `/proc/net`, on Linux. macOS gives its
 * table to nobody but its own programs, so there the port is asked for (`tcpPortIsTaken`) and `lsof`
 * says whether it is ours.
 */

/** Where the tables of this system are read; a test names a fixture. */
interface PortTables {
  platform?: NodeJS.Platform;
  /** Where Linux mounts its network tables. */
  tableRoot?: string;
  /** How the programs of macOS are run. */
  darwinCommand?: DarwinPortCommand;
  /** How macOS is asked whether a port is taken. */
  darwinPortIsTaken?: (port: number) => Promise<boolean>;
}

const LISTEN_STATE = '0A';
/** A closed connection the kernel remembers for a minute; a listener may stand on its port. */
const TIME_WAIT_STATE = '06';
const SOCKET_LINK = /^socket:\[(\d+)\]$/;

/** The sockets of a table that stand on this port of the machine. */
function socketsOn(table: string, port: number): { state: string; inode: string }[] {
  const wanted = port.toString(16).toUpperCase().padStart(4, '0');
  return table.split('\n').flatMap((line, row) => {
    const fields = line.trim().split(/\s+/);
    const [local, state, inode] = [fields[1], fields[3], fields[9]];
    if (row === 0 || !local || !state || !inode) return [];
    /* A listener on any address answers 127.0.0.1, so only the port narrows it. */
    return local.slice(local.lastIndexOf(':') + 1) === wanted ? [{ state, inode }] : [];
  });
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
  const found = (await readPortSockets(port, tableRoot)).filter(
    ({ state }) => state === LISTEN_STATE,
  );
  return [...new Set(found.map(({ inode }) => inode))];
}

async function readPortSockets(port: number, tableRoot: string) {
  const [v4, v6] = await Promise.all([
    readFile(`${tableRoot}/tcp`, 'utf8'),
    readTextOrNull(`${tableRoot}/tcp6`),
  ]);
  return [v4, v6].flatMap((table) => (table === null ? [] : socketsOn(table, port)));
}

/**
 * Whether a port may be given to a program that is to listen on it.
 *
 * A listener is not the only one who holds a port: the kernel gives an outgoing connection a port of
 * the same range, and nothing can listen on it until that connection ends. Such a port was issued as
 * free, and the program given it died with `EADDRINUSE`. macOS answers for both, because there the
 * port is asked for itself.
 */
export async function probePortToIssue(
  port: number,
  tables: PortTables = {},
): Promise<'free' | 'occupied'> {
  if ((tables.platform ?? process.platform) === 'darwin')
    return probeLocalPort(port, tables);
  const sockets = await readPortSockets(port, tables.tableRoot ?? '/proc/net');
  return sockets.some(({ state }) => state !== TIME_WAIT_STATE) ? 'occupied' : 'free';
}

/**
 * Whether anyone at all is listening, on Linux and on
 * macOS alike. Linux answers from the kernel table and touches nothing; on macOS the port is bound and
 * let go in one moment, and is as free for whoever comes next as it was. A table that cannot be read
 * rejects: callers treat a probe that did not answer as a port they may not hand out,
 * never as a free one.
 */
export async function probeLocalPort(
  port: number,
  tables: PortTables = {},
): Promise<'free' | 'occupied'> {
  const listening =
    (tables.platform ?? process.platform) === 'darwin'
      ? await (tables.darwinPortIsTaken ?? tcpPortIsTaken)(port)
      : (await readListeningPortInodes(port, tables.tableRoot)).length > 0;
  return listening ? 'occupied' : 'free';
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
export async function classifyListenerOwnership(
  input: { port: number; processGroupId: number } & PortTables,
): Promise<ListenerOwnership> {
  try {
    if ((input.platform ?? process.platform) === 'darwin') {
      if (!(await (input.darwinPortIsTaken ?? tcpPortIsTaken)(input.port)))
        return 'absent';
      return (await darwinGroupListensOn(input, input.darwinCommand))
        ? 'ours'
        : 'foreign';
    }
  } catch (cause) {
    console.error('listener-ownership-unreadable: the system did not answer', cause);
    return 'unreadable';
  }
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
