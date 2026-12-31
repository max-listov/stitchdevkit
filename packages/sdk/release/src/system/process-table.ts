import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { loadDarwinProcessRows } from './darwin-process-rows.ts';
import { parseCpuTimeMs } from './ps-time.ts';

/*
 * Every process of a Mac with its parent, its memory and its time. A run and each compiler place read it once a
 * second, so it is asked of `libproc` in this process: `ps` was a process of its own for every reading, and the
 * wrappers of a busy machine started several a second. `ps` answers where `bun:ffi` does not exist.
 */

export interface ProcessRow {
  readonly pid: number;
  readonly parent: number;
  /**
   * Its footprint, which counts the pages macOS compressed: resident memory was half of what a Swift build held.
   * `ps` knows only that. `null` where macOS keeps it back: a process of another account, unless root asks.
   */
  readonly memoryBytes: number | null;
  readonly cpuMs: number | null;
  /** For how long it runs. */
  readonly runsMs: number | null;
  /** When it started, in milliseconds of the epoch; `ps` says only for how long it runs. */
  readonly startedAt?: number;
  /** The name of its executable, without the directory. */
  readonly name: string;
}

export type ProcessTable = ReadonlyMap<number, ProcessRow>;

const PS_TIMEOUT_MS = 2_000;
const PS_MAX_BYTES = 8 * 1_024 * 1_024;
const KIB = 1_024;

/** The columns end with the command, whose path may hold spaces. */
const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+?)\s*$/u;

/** The lines of `ps -o pid=,ppid=,rss=,time=,etime=,comm=`. */
export function parsePsTable(listing: string): Map<number, ProcessRow> {
  const processes = new Map<number, ProcessRow>();
  for (const line of listing.split('\n')) {
    const [, pid, parent, rss, time, elapsed, command] = ROW.exec(line) ?? [];
    if (command === undefined) continue;
    processes.set(Number(pid), {
      pid: Number(pid),
      parent: Number(parent),
      memoryBytes: Number(rss) * KIB,
      cpuMs: parseCpuTimeMs(time ?? ''),
      runsMs: parseCpuTimeMs(elapsed ?? ''),
      name: path.basename(command),
    });
  }
  return processes;
}

async function readPsTable(): Promise<ProcessTable> {
  const outcome = await runFiniteCommand({
    argv: ['ps', '-axwwo', 'pid=,ppid=,rss=,time=,etime=,comm='],
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: PS_MAX_BYTES } },
    timeoutMs: PS_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0)
    throw new Error(`ps exited ${outcome.exitCode ?? outcome.signal}`);
  return parsePsTable(
    commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
  );
}

let nativeRows: ReturnType<typeof loadDarwinProcessRows> | undefined;

async function readTable(): Promise<ProcessTable> {
  nativeRows ??= loadDarwinProcessRows();
  const rows = await nativeRows;
  return rows === null ? readPsTable() : rows();
}

let inFlight: Promise<ProcessTable> | null = null;

/** The processes now. Whoever asks while they are read takes the same answer. */
export function readProcessTable(
  read: () => Promise<ProcessTable> = readTable,
): Promise<ProcessTable> {
  inFlight ??= read().finally(() => {
    inFlight = null;
  });
  return inFlight;
}
