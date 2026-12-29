import { constants } from 'node:os';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { LIBC_LIBRARY, loadErrno } from '../../../src/libc.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import {
  DARWIN_PATH_BYTES,
  ENDED_PROCESS_STATUS,
  PROC_ALL_PIDS,
  PROC_PIDFDVNODEPATHINFO,
  PROC_PIDLISTFDS,
  PROC_PIDT_SHORTBSDINFO,
  PROC_PIDVNODEPATHINFO,
  PROCESS_DIRECTORIES,
  PROCESS_SHORT_INFO,
  PROX_FDTYPE_VNODE,
  VNODE_FDINFO_PATH,
} from './darwin-proc-info.ts';

/*
 * What every other process of a Mac uses. macOS has no procfs; `libproc` shows the working directory
 * and the open files of a process to its own account and to root, and nothing of them to anybody else.
 * Some files of Apple's own services are kept even from their account: `libproc` lists the descriptor and
 * refuses its path. `lsof` of the system is entitled to read those, so it is asked about them alone.
 */

/** The paths a process works in and holds open, or its command line where the system shows no more. */
export type ProcessUse =
  { readonly paths: readonly string[] } | { readonly command: string };

/**
 * `partial`: all but the descriptors in `refused`, which are open and whose paths the system keeps back.
 * `gone`: it ended before it was read. `unreadable`: it runs, and what it holds is not known.
 */
export type ProcessPathsRead =
  | { state: 'read'; paths: string[] }
  | { state: 'partial'; paths: string[]; refused: number[] }
  | { state: 'gone' }
  | { state: 'unreadable' };

/** The paths behind the descriptors of processes, by process and descriptor. */
type OpenFiles = ReadonlyMap<number, ReadonlyMap<number, readonly string[]>>;

export interface DarwinProcessTable {
  /** Every process, or `null` when the list came back cut. */
  pids(): number[] | null;
  /** The account of a running process; `null` when there is no such process any more. */
  accountOf(pid: number): number | null;
  pathsOf(pid: number): ProcessPathsRead;
  /** The command line of every process, by its number. */
  commands(): Promise<ReadonlyMap<number, string>>;
  /** What `lsof` says of these processes. */
  openFiles(pids: readonly number[]): Promise<OpenFiles>;
}

/**
 * What the other processes use, or `null` when one of them could not be read: the process that is
 * not known may be the one in the directory.
 *
 * A process of another account is judged by its command line, the only thing macOS shows of it. A Mac
 * always runs some hundreds of them, so refusing for each would refuse for ever.
 */
export async function darwinProcessUse(
  table: DarwinProcessTable,
  self: { pid: number; account: number },
): Promise<ProcessUse[] | null> {
  const pids = table.pids();
  if (pids === null) return null;
  /* Read after the list, so a process of the list that is not here has ended. */
  const commands = await table.commands();
  const uses: ProcessUse[] = [];
  const refused = new Map<number, readonly number[]>();
  for (const pid of pids) {
    if (pid === self.pid) continue;
    const account = table.accountOf(pid);
    if (account === null) continue;
    if (self.account !== 0 && account !== self.account) {
      const command = commands.get(pid);
      if (command !== undefined) uses.push({ command });
      else if (table.accountOf(pid) !== null) return null;
      continue;
    }
    const read = table.pathsOf(pid);
    if (read.state === 'unreadable') return null;
    if (read.state === 'gone') continue;
    uses.push({ paths: read.paths });
    if (read.state === 'partial') refused.set(pid, read.refused);
  }
  if (refused.size === 0) return uses;
  const open = await table.openFiles([...refused.keys()]);
  for (const [pid, descriptors] of refused) {
    const paths = descriptors.map((descriptor) => open.get(pid)?.get(descriptor));
    /* One that was closed meanwhile is not told from one nobody can read, unless its process has ended. */
    if (paths.includes(undefined) && table.accountOf(pid) !== null) return null;
    uses.push({ paths: paths.flatMap((path) => path ?? []) });
  }
  return uses;
}

/**
 * The answer of `lsof -Fpfn`: `p` begins a process, `f` one of its descriptors, `n` is its name. A name that is
 * no path is an error `lsof` met, and is left out. Bytes it does not print stand as `\xNN`: both readings of
 * such a name are given, because it is only asked whether a path lies in a directory.
 */
export function parseOpenFiles(
  listing: string,
): Map<number, Map<number, readonly string[]>> {
  const processes = new Map<number, Map<number, readonly string[]>>();
  let files: Map<number, readonly string[]> | undefined;
  let descriptor: number | null = null;
  for (const line of listing.split('\n')) {
    const value = line.slice(1);
    if (line.startsWith('p')) {
      files = new Map();
      processes.set(Number(value), files);
      descriptor = null;
    } else if (line.startsWith('f'))
      descriptor = /^\d+$/.test(value) ? Number(value) : null;
    else if (line.startsWith('n/') && descriptor !== null) {
      const plain = value.replaceAll(/(?:\\x[0-9a-f]{2})+/g, (bytes) =>
        Buffer.from(bytes.replaceAll('\\x', ''), 'hex').toString(),
      );
      files?.set(descriptor, plain === value ? [value] : [value, plain]);
    }
  }
  return processes;
}

async function openFilesOf(pids: readonly number[]): Promise<OpenFiles> {
  /* It exits with 1 when one of the processes has ended: the answer is judged by what it names. */
  const outcome = await runFiniteCommand({
    argv: ['/usr/sbin/lsof', '-nPw', '-p', pids.join(','), '-Fpfn'],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 * 1024 } },
    timeoutMs: 15_000,
  });
  return parseOpenFiles(
    commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
  );
}

/** The lines of `ps -o pid=,command=`. */
export function parseProcessCommands(listing: string): Map<number, string> {
  const commands = new Map<number, string>();
  for (const line of listing.split('\n')) {
    const match = /^\s*(\d+)(?:\s+(.*))?$/.exec(line);
    if (match?.[1]) commands.set(Number(match[1]), match[2] ?? '');
  }
  return commands;
}

async function processCommands(): Promise<Map<number, string>> {
  const outcome = await runFiniteCommand({
    argv: ['/bin/ps', '-axww', '-o', 'pid=,command='],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 * 1024 } },
    timeoutMs: 15_000,
  });
  if (outcome.exitCode !== 0)
    throw new Error(`ps did not list the processes (exit ${String(outcome.exitCode)})`);
  return parseProcessCommands(
    commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
  );
}

/** The table of this Mac; `null` on a system that is not macOS. */
export async function loadDarwinProcessTable(): Promise<DarwinProcessTable | null> {
  const library = LIBC_LIBRARY[process.platform];
  if (process.platform !== 'darwin' || library === undefined) return null;
  // load-on-demand: bun:ffi exists only in Bun, and this module is loaded under Node too.
  const { dlopen, FFIType } = await loadOnDemand(() => import('bun:ffi'));
  const { i32, ptr, u32, u64 } = FFIType;
  const { symbols: libc } = dlopen(library, {
    proc_listpids: { args: [u32, u32, ptr, i32], returns: i32 },
    proc_pidinfo: { args: [i32, i32, u64, ptr, i32], returns: i32 },
    proc_pidfdinfo: { args: [i32, i32, i32, ptr, i32], returns: i32 },
  });
  const errno = await loadErrno();
  const { EACCES, EBADF, ENOENT, EPERM, ESRCH } = constants.errno;
  const decoder = new TextDecoder();
  const pathAt = (bytes: Uint8Array, at: number): string => {
    const field = bytes.subarray(at, at + DARWIN_PATH_BYTES);
    const end = field.indexOf(0);
    return decoder.decode(end < 0 ? field : field.subarray(0, end));
  };
  const directories = new Uint8Array(PROCESS_DIRECTORIES.size);
  const short = new Uint8Array(PROCESS_SHORT_INFO.size);
  const shortView = new DataView(short.buffer);
  const file = new Uint8Array(VNODE_FDINFO_PATH.size);
  const failed = (): ProcessPathsRead => ({
    state: errno() === ESRCH ? 'gone' : 'unreadable',
  });
  return {
    pids: () => {
      /* Asked without a buffer it says how much room the list takes, with some to spare. */
      const room = libc.proc_listpids(PROC_ALL_PIDS, 0, null, 0);
      if (room <= 0) return null;
      const pids = new Int32Array(room / 4 + 1_024);
      const bytes = libc.proc_listpids(PROC_ALL_PIDS, 0, pids, pids.byteLength);
      if (bytes <= 0 || bytes >= pids.byteLength) return null;
      return [...pids.subarray(0, bytes / 4)].filter((pid) => pid > 0);
    },
    accountOf: (pid) => {
      const { size, status, account } = PROCESS_SHORT_INFO;
      if (libc.proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, short, size) !== size)
        return null;
      return shortView.getUint32(status, true) === ENDED_PROCESS_STATUS
        ? null
        : shortView.getUint32(account, true);
    },
    pathsOf: (pid) => {
      const { size, workingDirectory } = PROCESS_DIRECTORIES;
      if (libc.proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, directories, size) !== size)
        return failed();
      const paths = [pathAt(directories, workingDirectory)];
      /* The room of the list first: a zero there is a refusal, and a zero of the list is no open file. */
      const room = libc.proc_pidinfo(pid, PROC_PIDLISTFDS, 0, null, 0);
      if (room <= 0) return failed();
      /* Pairs of a descriptor and its type. */
      const files = new Int32Array(room / 4 + 256);
      const bytes = libc.proc_pidinfo(pid, PROC_PIDLISTFDS, 0, files, files.byteLength);
      if (bytes >= files.byteLength) return { state: 'unreadable' };
      const refused: number[] = [];
      for (let at = 0; at < Math.max(0, bytes) / 4; at += 2) {
        const descriptor = files[at];
        if (descriptor === undefined || files[at + 1] !== PROX_FDTYPE_VNODE) continue;
        const read = libc.proc_pidfdinfo(
          pid,
          descriptor,
          PROC_PIDFDVNODEPATHINFO,
          file,
          VNODE_FDINFO_PATH.size,
        );
        if (read === VNODE_FDINFO_PATH.size)
          paths.push(pathAt(file, VNODE_FDINFO_PATH.path));
        else {
          /* Closed since the list was read, or a file that is no longer there: it names nothing. */
          const cause = errno();
          if (cause === ESRCH) return { state: 'gone' };
          if (cause === EPERM || cause === EACCES) refused.push(descriptor);
          else if (cause !== EBADF && cause !== ENOENT) return { state: 'unreadable' };
        }
      }
      return refused.length === 0
        ? { state: 'read', paths }
        : { state: 'partial', paths, refused };
    },
    commands: processCommands,
    openFiles: openFilesOf,
  };
}
