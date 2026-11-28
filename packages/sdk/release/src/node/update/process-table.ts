import { readdir, readFile, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../../src/fs-presence.ts';
import { commandText, runFiniteCommand } from '../../../../src/index.ts';
import { READ_SERVICE } from '../../host-apps/install/linux-units.ts';
import { readRuntimeOwnerLaunchAgent } from '../../host-apps/launchd.ts';
import { isDevkitBundleLauncher } from '../../host-apps/macos-bundle/paths.ts';

/** One live process, as far as the previous-generation measurement needs to know it. */
export interface ProcessRecord {
  pid: number;
  ppid: number;
  /** Resolved executable path, without the kernel's suffix for a file that was replaced. */
  executable: string | null;
  /** The arguments, each one whole; empty where the platform does not separate them. */
  argv: readonly string[];
  /**
   * The arguments as one line, joined by spaces, where the platform gives them only so: an
   * argument may itself hold spaces, so the line cannot be split back. `null` where `argv` is
   * exact.
   */
  commandLine: string | null;
  /** The main process of the service the installer itself stops and starts around the switch. */
  residentService: boolean;
}

export type ProcessTableReader = (signal?: AbortSignal) => Promise<ProcessRecord[]>;

export class ProcessTableUnreadable extends Error {
  constructor(cause: unknown) {
    super('process table unreadable', { cause });
    this.name = 'ProcessTableUnreadable';
  }
}

const DELETED_SUFFIX = ' (deleted)';

/**
 * The path a process was started from. Linux reports an executable replaced on disk after the
 * start (a runtime upgrade) as `<path> (deleted)`; the path is what a definition names, and it is
 * the same path, so the suffix is not a different executable.
 */
export function executableOnDisk(link: string): string {
  return link.endsWith(DELETED_SUFFIX) ? link.slice(0, -DELETED_SUFFIX.length) : link;
}

function errorCode(error: unknown): string | null {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : null;
}

/** A process that exited between listing and reading, or a kernel thread: it has no executable to measure. */
function isGone(error: unknown): boolean {
  return isMissing(error) || errorCode(error) === 'ESRCH';
}

/**
 * The executable of a process, or `null` when the kernel keeps it from this reader: another
 * user's process has an unreadable `exe` link, and such a process is judged by its command line,
 * which every user can read. A process that is gone has no executable either, and the caller's
 * next read says so.
 */
async function readExecutable(home: string): Promise<string | null> {
  try {
    return executableOnDisk(await readlink(path.join(home, 'exe')));
  } catch (error) {
    if (errorCode(error) === 'EACCES') return null;
    throw error;
  }
}

async function readLinuxProcess(
  procRoot: string,
  pid: number,
): Promise<(ProcessRecord & { inReadService: boolean }) | null> {
  const home = path.join(procRoot, String(pid));
  try {
    const exe = await readExecutable(home);
    const cmdline = await readFile(path.join(home, 'cmdline'), 'utf8');
    const stat = await readFile(path.join(home, 'stat'), 'utf8');
    const cgroup = await readFile(path.join(home, 'cgroup'), 'utf8');
    // The command name may hold spaces and parentheses; the fields that follow it do not.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return {
      pid,
      ppid: Number(fields[1]),
      executable: exe,
      argv: cmdline.split('\0').filter((part) => part !== ''),
      commandLine: null,
      residentService: false,
      inReadService: cgroup.split('\n').some((line) => line.endsWith(`/${READ_SERVICE}`)),
    };
  } catch (error) {
    if (isGone(error)) return null;
    throw error;
  }
}

/** Every process through procfs; any entry procfs refuses to describe makes the whole table unreadable. */
export function linuxProcessTable(procRoot = '/proc'): ProcessTableReader {
  return async (signal?: AbortSignal) => {
    try {
      signal?.throwIfAborted();
      const records: Awaited<ReturnType<typeof readLinuxProcess>>[] = [];
      for (const entry of await readdir(procRoot)) {
        signal?.throwIfAborted();
        if (!/^[0-9]+$/.test(entry)) continue;
        records.push(await readLinuxProcess(procRoot, Number(entry)));
      }
      const present = records.filter((record) => record !== null);
      const inService = new Set(
        present.filter((record) => record.inReadService).map((record) => record.pid),
      );
      // Only the unit's own process: a job it started runs in the same cgroup and is a writer.
      return present.map(({ inReadService, ...record }) => ({
        ...record,
        residentService: inReadService && !inService.has(record.ppid),
      }));
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ProcessTableUnreadable(error);
    }
  };
}

/** The bound of one `ps` listing of every process. */
const PS_LISTING_TIMEOUT_MS = 15_000;
/** The bound of one `ps` read of a single process's parent. */
const DARWIN_PARENT_READ_TIMEOUT_MS = 5_000;
/** The bound of one `launchctl print` of the resident's launch agent. */
const RESIDENT_PID_READ_MS = 5_000;
/**
 * The longest one reading of the process table takes when each command keeps its bound: two
 * `ps` listings and the resident's launch agent on macOS. procfs has no command to bound.
 */
export const PROCESS_TABLE_READ_BUDGET_MS =
  2 * PS_LISTING_TIMEOUT_MS + RESIDENT_PID_READ_MS;

/** One `ps` listing of every process with the given columns, read whole. */
async function listDarwinColumns(columns: string, signal?: AbortSignal): Promise<string> {
  const listed = await runFiniteCommand({
    argv: ['/bin/ps', '-axww', '-o', columns],
    environment: { declared: { PATH: '/usr/bin:/bin' } },
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 8 * 1024 ** 2 } },
    timeoutMs: PS_LISTING_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
  if (listed.exitCode !== 0) throw new Error('ps exited non-zero');
  return commandText(listed, 'stdout', { trim: false });
}

/** One `pid ppid comm` line per process: the executable as the kernel names it. */
const listDarwinProcesses = (signal?: AbortSignal) =>
  listDarwinColumns('pid=,ppid=,comm=', signal);

/**
 * One `pid args` line per process. `comm` and `args` are two listings because each may hold
 * spaces, and two such columns on one line cannot be told apart.
 */
const listDarwinArguments = (signal?: AbortSignal) =>
  listDarwinColumns('pid=,args=', signal);

/** The command lines of a `pid args` listing, by pid. */
function darwinCommandLines(listing: string): Map<number, string> {
  const lines = new Map<number, string>();
  for (const line of listing.split('\n')) {
    const match = /^\s*(\d+)\s+(\S.*)$/.exec(line);
    if (match?.[1] && match[2]) lines.set(Number(match[1]), match[2]);
  }
  return lines;
}

/** Reads the parent PID of one Darwin process via `/bin/ps`, or null when gone/unavailable. */
export async function readDarwinParentPid(
  pid: number,
  signal?: AbortSignal,
): Promise<number | null> {
  const listed = await runFiniteCommand({
    argv: ['/bin/ps', '-o', 'ppid=', '-p', String(pid)],
    environment: { declared: { PATH: '/usr/bin:/bin' } },
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 4096 } },
    timeoutMs: DARWIN_PARENT_READ_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
  if (listed.exitCode !== 0) return null;
  const parsed = Number(commandText(listed, 'stdout', { trim: true }));
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** The pid of the resident service, as its launch agent reports it. */
async function darwinResidentPid(signal?: AbortSignal): Promise<number | null> {
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  // tolerates: an agent that is not loaded reports no pid; the resident is then counted as a writer, the conservative side.
  return readRuntimeOwnerLaunchAgent({ uid, ...(signal ? { signal } : {}) })
    .then((agent) => agent.pid)
    .catch((error: unknown) => {
      if (signal?.aborted) throw error;
      return null;
    });
}

/**
 * The executable `ps` names, resolved where this user may resolve it, and kept as `ps` reported
 * it where it may not: the process is gone, or its path runs through a directory this user cannot
 * search. macOS starts system helpers from such directories
 * (`/private/var/db/com.apple.xpc.roleaccountd.staging`). Such a path is compared as reported,
 * against the library root as written and as resolved: a process started from either spelling of
 * a generation is still a writer, and a helper outside them no longer makes the whole table
 * unreadable. A generation reached only through a third spelling of the root that runs through a
 * closed directory is not recognised; the node writes its generations under its own root, so it
 * does not start one that way. Any other failure to resolve is a table nobody can judge.
 */
async function darwinExecutable(
  command: string,
  resolve: (file: string) => Promise<string>,
): Promise<string | null> {
  if (!path.isAbsolute(command)) return null;
  try {
    return await resolve(command);
  } catch (error) {
    const code = errorCode(error);
    if (isGone(error) || code === 'EACCES' || code === 'EPERM') return command;
    throw error;
  }
}

/**
 * Darwin has no procfs: the table is `ps`, and the resident is the pid its launch agent reports.
 * `ps` gives the arguments only joined into one line, so they are kept as that line: an
 * interpreter running a file of a previous generation (`bun <root>/<version>/cli.ts`) is judged
 * by it. A process that started between the two listings has no line yet and is judged by its
 * executable; the next reading has both.
 */
export function darwinProcessTable(
  probes: {
    list?: (signal?: AbortSignal) => Promise<string>;
    listArguments?: (signal?: AbortSignal) => Promise<string>;
    residentPid?: (signal?: AbortSignal) => Promise<number | null>;
    resolve?: (file: string) => Promise<string>;
  } = {},
): ProcessTableReader {
  const list = probes.list ?? listDarwinProcesses;
  const listArguments = probes.listArguments ?? listDarwinArguments;
  const readResidentPid = probes.residentPid ?? darwinResidentPid;
  const resolve = probes.resolve ?? ((file: string) => realpath(file));
  return async (signal?: AbortSignal) => {
    try {
      signal?.throwIfAborted();
      const listing = await list(signal);
      const commandLines = darwinCommandLines(await listArguments(signal));
      const residentPid = await readResidentPid(signal);
      const records: ProcessRecord[] = [];
      for (const line of listing.split('\n')) {
        signal?.throwIfAborted();
        const match = /^\s*(\d+)\s+(\d+)\s+(\S.*)$/.exec(line);
        if (!match?.[1] || !match[2] || !match[3]) continue;
        const command = match[3];
        const executable = await darwinExecutable(command, resolve);
        records.push({
          pid: Number(match[1]),
          ppid: Number(match[2]),
          executable,
          argv: [],
          commandLine: commandLines.get(Number(match[1])) ?? command,
          residentService: Number(match[1]) === residentPid,
        });
      }
      /*
       * When launchd starts the resident through the signed StitchDevKit bundle launcher,
       * `residentPid` belongs to that thin wrapper and its immediate child is `node-read-service`.
       * Mark that immediate child as `residentService` too, while keeping grandchildren (jobs) as writers.
       */
      if (residentPid !== null) {
        const launcherRecord = records.find((record) => record.pid === residentPid);
        if (launcherRecord && isDevkitBundleLauncher(launcherRecord.executable)) {
          for (const record of records) {
            if (record.ppid === residentPid) record.residentService = true;
          }
        }
      }
      return records;
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ProcessTableUnreadable(error);
    }
  };
}

export function defaultProcessTable(platform: NodeJS.Platform): ProcessTableReader {
  return platform === 'darwin' ? darwinProcessTable() : linuxProcessTable();
}
