import path from 'node:path';
import { LIBC_LIBRARY } from '../../../src/libc.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import {
  ENDED_PROCESS_STATUS,
  PROC_ALL_PIDS,
  PROC_PIDT_SHORTBSDINFO,
  PROC_PIDTASKALLINFO,
  PROCESS_SHORT_INFO,
  PROCESS_TASK_INFO,
  PROCESS_USAGE,
  RUSAGE_INFO_V0,
} from './darwin-proc-info.ts';
import type { ProcessRow } from './process-table.ts';

/** What `libproc` says beside the row every system has. */
export interface DarwinProcessRow extends ProcessRow {
  readonly group: number;
  /** It ended, and its parent did not ask how: it holds nothing. */
  readonly isEnded: boolean;
}

/** `mach_timebase_info`: how many nanoseconds a tick of the processor time is, as a fraction. */
export interface MachTimebase {
  readonly numer: number;
  readonly denom: number;
}

const NANOSECONDS_IN_MS = 1_000_000;
/** `PROC_PIDPATHINFO_MAXSIZE`. */
const PATH_BYTES = 4_096;
const decoder = new TextDecoder();

function textAt(bytes: Uint8Array, at: number, length: number): string {
  const field = bytes.subarray(at, at + length);
  const end = field.indexOf(0);
  return decoder.decode(end < 0 ? field : field.subarray(0, end));
}

/** A `struct proc_taskallinfo`. Its times are ticks, which are nanoseconds on Intel and are not on Apple silicon. */
export function decodeTaskInfo(
  bytes: Uint8Array,
  timebase: MachTimebase,
  now: number,
): DarwinProcessRow & { readonly isNameCut: boolean } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u64 = (offset: number) => Number(view.getBigUint64(offset, true));
  const ticks = u64(PROCESS_TASK_INFO.userTime) + u64(PROCESS_TASK_INFO.systemTime);
  const startedAt =
    u64(PROCESS_TASK_INFO.startSeconds) * 1_000 +
    u64(PROCESS_TASK_INFO.startMicroseconds) / 1_000;
  const name = textAt(bytes, PROCESS_TASK_INFO.name, PROCESS_TASK_INFO.nameBytes);
  return {
    pid: view.getUint32(PROCESS_TASK_INFO.pid, true),
    parent: view.getUint32(PROCESS_TASK_INFO.parent, true),
    group: view.getUint32(PROCESS_TASK_INFO.group, true),
    isEnded: false,
    memoryBytes: u64(PROCESS_TASK_INFO.residentSize),
    cpuMs: (ticks * timebase.numer) / timebase.denom / NANOSECONDS_IN_MS,
    runsMs: Math.max(0, now - startedAt),
    startedAt,
    name:
      name === ''
        ? textAt(bytes, PROCESS_TASK_INFO.command, PROCESS_TASK_INFO.commandBytes)
        : name,
    isNameCut: name.length >= PROCESS_TASK_INFO.nameBytes - 1,
  };
}

/** The footprint in a `struct rusage_info_v0`. */
export const decodeFootprint = (bytes: Uint8Array): number =>
  Number(
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(
      PROCESS_USAGE.footprint,
      true,
    ),
  );

/** What macOS says of a process of another account: whose child it is, and the beginning of its name. */
export function decodeShortInfo(bytes: Uint8Array): DarwinProcessRow {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    pid: view.getUint32(PROCESS_SHORT_INFO.pid, true),
    parent: view.getUint32(PROCESS_SHORT_INFO.parent, true),
    group: view.getUint32(PROCESS_SHORT_INFO.group, true),
    isEnded: view.getUint32(PROCESS_SHORT_INFO.status, true) === ENDED_PROCESS_STATUS,
    memoryBytes: null,
    cpuMs: null,
    runsMs: null,
    name: textAt(bytes, PROCESS_SHORT_INFO.command, PROCESS_SHORT_INFO.commandBytes),
  };
}

/** Reads every process of this Mac; `null` on another system and under a runtime without `bun:ffi`. */
export async function loadDarwinProcessRows(): Promise<
  (() => Map<number, DarwinProcessRow>) | null
> {
  const library = LIBC_LIBRARY[process.platform];
  if (
    process.platform !== 'darwin' ||
    typeof Bun === 'undefined' ||
    library === undefined
  )
    return null;
  // load-on-demand: bun:ffi exists only in Bun, and this module is loaded under Node too.
  const { dlopen, FFIType } = await loadOnDemand(() => import('bun:ffi'));
  const { i32, ptr, u32, u64 } = FFIType;
  const { symbols: libc } = dlopen(library, {
    proc_listpids: { args: [u32, u32, ptr, i32], returns: i32 },
    proc_pidinfo: { args: [i32, i32, u64, ptr, i32], returns: i32 },
    proc_pid_rusage: { args: [i32, i32, ptr], returns: i32 },
    proc_pidpath: { args: [i32, ptr, u32], returns: i32 },
    mach_timebase_info: { args: [ptr], returns: i32 },
  });
  const fraction = new Uint32Array(2);
  const isTimebaseRead = libc.mach_timebase_info(fraction) === 0;
  const [numer = 0, denom = 0] = fraction;
  if (!isTimebaseRead || numer === 0 || denom === 0)
    throw new Error('mach-timebase-unavailable');
  const task = new Uint8Array(PROCESS_TASK_INFO.size);
  const usage = new Uint8Array(PROCESS_USAGE.size);
  const short = new Uint8Array(PROCESS_SHORT_INFO.size);
  const file = new Uint8Array(PATH_BYTES);
  const nameOf = (pid: number, known: string): string => {
    const length = libc.proc_pidpath(pid, file, PATH_BYTES);
    return length > 0 ? path.basename(textAt(file, 0, length)) : known;
  };
  const rowOf = (pid: number, now: number): DarwinProcessRow | null => {
    if (
      libc.proc_pidinfo(pid, PROC_PIDTASKALLINFO, 0, task, task.length) === task.length
    ) {
      const { isNameCut, ...row } = decodeTaskInfo(task, { numer, denom }, now);
      const isMeasured = libc.proc_pid_rusage(pid, RUSAGE_INFO_V0, usage) === 0;
      return {
        ...row,
        ...(isMeasured ? { memoryBytes: decodeFootprint(usage) } : {}),
        ...(isNameCut ? { name: nameOf(pid, row.name) } : {}),
      };
    }
    const read = libc.proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, short, short.length);
    /* It ended since the list was made. */
    return read === short.length ? decodeShortInfo(short) : null;
  };
  return () => {
    /* Asked without a buffer it says how much room the list takes, with some to spare. */
    const room = libc.proc_listpids(PROC_ALL_PIDS, 0, null, 0);
    const pids = new Int32Array(Math.max(0, room) / 4 + 1_024);
    const bytes = libc.proc_listpids(PROC_ALL_PIDS, 0, pids, pids.byteLength);
    if (room <= 0 || bytes <= 0 || bytes >= pids.byteLength)
      throw new Error('process-list-unavailable');
    const rows = new Map<number, DarwinProcessRow>();
    const now = Date.now();
    for (const pid of pids.subarray(0, bytes / 4)) {
      const row = pid > 0 ? rowOf(pid, now) : null;
      if (row !== null) rows.set(pid, row);
    }
    return rows;
  };
}
