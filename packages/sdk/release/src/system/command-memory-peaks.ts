import {
  isProcessTreeMemorySupported,
  processTreeResidentBytes,
} from './process-tree-memory.ts';

/** How often the running commands are read together; a compiler's peak lasts seconds, not milliseconds. */
const SAMPLE_INTERVAL_MS = 1_000;

/** The peak resident memory of a command's process tree, as the sampler read it. */
export interface CommandMemoryPeak {
  /** The highest sum of the tree's resident memory any one reading found, in bytes. */
  peakBytes: number;
  /** How many readings the command lived through; one is the reading taken when it started. */
  samples: number;
  sampledEveryMs: number;
}

export interface CommandMemoryPeaks {
  /** Follow the tree under `pid` from now: read at once, then with every other running command. */
  track(key: string, pid: number): void;
  /** Stop following it and say what it peaked at; `null` when no reading found it. */
  untrack(key: string): CommandMemoryPeak | null;
  finish(): Promise<void>;
}

/**
 * Read the resident memory of every running command's process tree together, once a second, and
 * keep each one's peak. One reading of the process table serves all of them, so a wave of thirty
 * gates costs one `ps` (or one pass over `/proc`) a second, not thirty. A sample the table refused
 * is a reading fewer: the measurement serves the next release's declaration, never this run.
 */
export function sampleCommandMemoryPeaks(
  input: {
    readTrees?: (roots: ReadonlySet<number>) => Promise<Map<number, number>>;
    intervalMs?: number;
    platform?: NodeJS.Platform;
  } = {},
): CommandMemoryPeaks {
  const platform = input.platform ?? process.platform;
  const intervalMs = input.intervalMs ?? SAMPLE_INTERVAL_MS;
  if (input.readTrees === undefined && !isProcessTreeMemorySupported(platform))
    return { track: () => {}, untrack: () => null, finish: async () => {} };
  const read =
    input.readTrees ??
    ((roots: ReadonlySet<number>) => processTreeResidentBytes(roots, { platform }));
  const tracked = new Map<string, { pid: number; peakBytes: number; samples: number }>();
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const sample = async () => {
    const running = [...tracked.values()];
    if (running.length === 0) return;
    let sums: Map<number, number>;
    try {
      sums = await read(new Set(running.map((entry) => entry.pid)));
    } catch {
      // tolerates: a reading the process table refused is one reading fewer; the run is not the sampler's.
      return;
    }
    for (const entry of running) {
      const bytes = sums.get(entry.pid);
      if (bytes === undefined) continue;
      entry.samples += 1;
      if (bytes > entry.peakBytes) entry.peakBytes = bytes;
    }
  };
  let pending: Promise<void> = Promise.resolve();
  const sampleNow = () => {
    if (stopped) return;
    pending = pending.then(sample);
  };
  return {
    track(key, pid) {
      tracked.set(key, { pid, peakBytes: 0, samples: 0 });
      timer ??= setInterval(sampleNow, intervalMs);
      sampleNow();
    },
    untrack(key) {
      const entry = tracked.get(key);
      tracked.delete(key);
      if (tracked.size === 0 && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      return entry === undefined || entry.samples === 0
        ? null
        : {
            peakBytes: entry.peakBytes,
            samples: entry.samples,
            sampledEveryMs: intervalMs,
          };
    },
    async finish() {
      stopped = true;
      if (timer !== null) clearInterval(timer);
      timer = null;
      await pending;
    },
  };
}
