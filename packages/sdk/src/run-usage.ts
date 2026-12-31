import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { createGuestMeter } from '../release/src/system/launchd-guests.ts';
import {
  type ProcessTable,
  readProcessTable,
} from '../release/src/system/process-table.ts';
import { processTreeMemoryBytes } from '../release/src/system/process-tree-memory.ts';
import { LIBC_LIBRARY } from './libc.ts';
import { loadOnDemand } from './load-on-demand.ts';

/*
 * What a run spent. The kernel gives a process the CPU time of the children it waited for, on Linux and
 * on macOS alike, so a run is measured without a look at its processes one by one. A run in a scope of
 * its own is also read from its cgroup, which counts a process nobody waited for and says the memory;
 * the scope is gone with its last process, so it is sampled while it lives. Without a scope the memory
 * is that of the processes below this one, and a page two of them share is counted in both. On macOS the
 * virtual machines and simulators the run called for are counted with it (`launchd-guests.ts`).
 */
const SAMPLE_MS = 1_000;
/** The command enters its scope a moment after it is started. */
const FIRST_SAMPLE_MS = 100;

export const RunUsageSchema = z.object({
  /** CPU time of the run and of everything it started; `null` where the system did not say. */
  cpuMs: z.int().min(0).nullable(),
  /**
   * The most memory a sample saw, a sample a second: the anonymous memory of the scope, and for a run without one
   * the memory of its processes, which is what is resident on Linux and the footprint on macOS. `null` for a run
   * that ended before the first sample.
   */
  peakMemoryBytes: z.int().min(0).nullable(),
});
export type RunUsage = z.infer<typeof RunUsageSchema>;

/** `struct rusage` begins with the user and the system time, each a `timeval` of 16 bytes. */
const RUSAGE_BYTES = 256;
const RUSAGE_CHILDREN = -1;

let childrenCpu: Promise<() => number | null> | undefined;

async function loadChildrenCpu(): Promise<() => number | null> {
  const library = LIBC_LIBRARY[process.platform];
  if (typeof Bun === 'undefined' || library === undefined) return () => null;
  // load-on-demand: bun:ffi exists only in Bun, and this module is loaded under Node too.
  const { dlopen, FFIType } = await loadOnDemand(() => import('bun:ffi'));
  const libc = dlopen(library, {
    getrusage: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  });
  return () => {
    const usage = new Uint8Array(RUSAGE_BYTES);
    if (libc.symbols.getrusage(RUSAGE_CHILDREN, usage) !== 0) return null;
    const view = new DataView(usage.buffer);
    const timeMs = (at: number) =>
      Number(view.getBigInt64(at, true)) * 1_000 + view.getInt32(at + 8, true) / 1_000;
    return timeMs(0) + timeMs(16);
  };
}

/** CPU time of the children this process has waited for, with its own when it does the work itself. */
async function cpuReader(own: boolean): Promise<() => number | null> {
  childrenCpu ??= loadChildrenCpu();
  // tolerates: a C library this process cannot open; the time is said as not measured, never as zero.
  const children = await childrenCpu.catch(() => () => null);
  return () => {
    const waited = children();
    if (waited === null || !own) return waited;
    const { user, system } = process.cpuUsage();
    return waited + (user + system) / 1_000;
  };
}

// tolerates: a file of /proc or cgroupfs whose process or scope has ended; the sample is not taken.
const textOrNull = (file: string): Promise<string | null> =>
  readFile(file, 'utf8').catch(() => null);

/** The cgroup of the scope `unit`, found by a child of this process that stands in it. */
async function scopeDirectory(unit: string): Promise<string | null> {
  // tolerates: no /proc to read; the scope is said as not measured.
  const threads = await readdir('/proc/self/task').catch(() => []);
  for (const thread of threads) {
    const children = await textOrNull(`/proc/self/task/${thread}/children`);
    for (const pid of children?.trim().split(' ') ?? []) {
      const cgroup = pid === '' ? null : await textOrNull(`/proc/${pid}/cgroup`);
      const line = cgroup?.split('\n').find((entry) => entry.startsWith('0::'));
      if (line?.endsWith(`/${unit}`)) return path.join('/sys/fs/cgroup', line.slice(3));
    }
  }
  return null;
}

function statOf(text: string | null, key: string): number | null {
  const found = text === null ? null : new RegExp(`^${key} (\\d+)$`, 'mu').exec(text);
  return found?.[1] === undefined ? null : Number(found[1]);
}

const larger = (left: number | null, right: number | null): number | null =>
  left === null || right === null ? (left ?? right) : Math.max(left, right);

export interface RunMeter {
  /** What the run spent so far; `null` when nothing of it could be measured. */
  read(): RunUsage | null;
  stop(): void;
}

/**
 * Measure everything this process starts from now on, and the scope `unit` when the run has one.
 * `own`: this process is the run, not the one that watches over it.
 */
export async function startRunMeter(input: {
  unit: string | null;
  own: boolean;
  /** What a test replaces: the processes of a Mac. */
  readGuests?: () => Promise<ProcessTable>;
}): Promise<RunMeter> {
  const { unit } = input;
  const cpu = await cpuReader(input.own);
  const before = cpu();
  let scopeCpuMs: number | null = null;
  let peakMemoryBytes: number | null = null;
  let directory: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const readTable =
    input.readGuests ?? (process.platform === 'darwin' ? readProcessTable : null);
  const guests = createGuestMeter({ root: process.pid, startedAt: Date.now() });
  const sampleTree = async (): Promise<void> => {
    // tolerates: a process table that could not be read once; the next sample reads it again.
    const table = (await readTable?.().catch(() => null)) ?? null;
    if (readTable !== null && table === null) return;
    // tolerates: the same, on a system where every process is read by itself.
    const read = await processTreeMemoryBytes(new Set([process.pid]), {
      below: !input.own,
      ...(table === null
        ? {}
        : { platform: 'darwin', readTable: () => Promise.resolve(table) }),
    }).catch(() => null);
    const guest = table === null ? 0 : guests.see(table, Date.now()).memoryBytes;
    const own = read?.get(process.pid) ?? null;
    peakMemoryBytes = larger(
      peakMemoryBytes,
      own === null && guest === 0 ? null : (own ?? 0) + guest,
    );
  };
  const sampleScope = async (scope: string): Promise<void> => {
    directory ??= await scopeDirectory(scope);
    if (directory !== null) {
      const usec = statOf(
        await textOrNull(path.join(directory, 'cpu.stat')),
        'usage_usec',
      );
      const anon = statOf(await textOrNull(path.join(directory, 'memory.stat')), 'anon');
      scopeCpuMs = larger(scopeCpuMs, usec === null ? null : usec / 1_000);
      peakMemoryBytes = larger(peakMemoryBytes, anon);
    }
  };
  const again = (afterMs: number): void => {
    timer = setTimeout(() => {
      const sampled = unit === null ? sampleTree() : sampleScope(unit);
      void sampled.then(() => {
        if (!stopped) again(SAMPLE_MS);
      });
    }, afterMs);
    timer.unref();
  };
  again(FIRST_SAMPLE_MS);
  return {
    read: () => {
      const now = cpu();
      /* Both count too little and never too much: a child nobody waited for, a last part of a second. */
      const measured = larger(
        before === null || now === null ? null : now - before,
        scopeCpuMs,
      );
      const cpuMs = measured === null ? null : measured + guests.read().cpuMs;
      return cpuMs === null && peakMemoryBytes === null
        ? null
        : { cpuMs: cpuMs === null ? null : Math.round(cpuMs), peakMemoryBytes };
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
