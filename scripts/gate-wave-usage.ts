import { readFile } from 'node:fs/promises';
import { ownCgroup } from 'stitchdevkit/release';

/**
 * What the run scope spent while one wave ran: its CPU time, and the largest anonymous memory a
 * sample of it saw.
 *
 * The table's peak is `memory.peak`, which counts page cache and is cumulative, so every whole run
 * reads 7.00 GiB from the suite on and says nothing about the waves after it; and a stage's seconds
 * say how long it took, not whether its cores were busy or its workers were waiting. The two
 * numbers here answer the questions a schedule is decided by: whether a wave has the cores to take
 * more workers, and whether its memory leaves room for them. `null` is "not measured here" (no
 * run scope, an unreadable file), never zero.
 */
export interface WaveUsage {
  stages: string[];
  seconds: number;
  cpuSeconds: number | null;
  anonPeakBytes: number | null;
}

/** The two readings a wave is measured by; a run outside a scope reads nothing. */
export interface ScopeUsageReader {
  cpuSeconds(): Promise<number | null>;
  anonBytes(): Promise<number | null>;
}

const RUN_SCOPE = /\/devkit-run-[0-9a-f]{12}\.scope$/;

/** A `key value` line of a cgroup stat file, or null when the file or the key is not there. */
async function statValue(file: string, key: string): Promise<number | null> {
  // tolerates: a stat file that cannot be read; the wave is reported as not measured, never as zero.
  const text = await readFile(file, 'utf8').catch(() => null);
  const line = text?.split('\n').find((entry) => entry.startsWith(`${key} `));
  const value = Number(line?.slice(key.length + 1));
  return line !== undefined && Number.isFinite(value) ? value : null;
}

/** The readers of the run scope this process runs in, or readers that answer null outside one. */
export function runScopeUsage(
  cgroup: string | null = ownCgroup(),
  root = '/sys/fs/cgroup',
): ScopeUsageReader {
  if (cgroup === null || !RUN_SCOPE.test(cgroup))
    return { cpuSeconds: async () => null, anonBytes: async () => null };
  const directory = `${root}${cgroup}`;
  return {
    cpuSeconds: async () => {
      const usec = await statValue(`${directory}/cpu.stat`, 'usage_usec');
      return usec === null ? null : usec / 1e6;
    },
    anonBytes: () => statValue(`${directory}/memory.stat`, 'anon'),
  };
}

/**
 * Run one wave and measure it: the CPU the scope used from its start to its end, and the largest
 * anonymous memory among samples taken every `intervalMs` while it ran, at its start and at its end.
 */
export async function measuredWave<T>(input: {
  stages: string[];
  reader: ScopeUsageReader;
  now: () => number;
  run: () => Promise<T>;
  intervalMs?: number;
}): Promise<{ value: T; usage: WaveUsage }> {
  let anonPeakBytes: number | null = null;
  const sample = async () => {
    const anon = await input.reader.anonBytes();
    if (anon !== null) anonPeakBytes = Math.max(anonPeakBytes ?? 0, anon);
  };
  const cpuBefore = await input.reader.cpuSeconds();
  const started = input.now();
  await sample();
  const sampling = setInterval(() => void sample(), input.intervalMs ?? 1_000);
  sampling.unref();
  try {
    const value = await input.run();
    clearInterval(sampling);
    await sample();
    const cpuAfter = await input.reader.cpuSeconds();
    return {
      value,
      usage: {
        stages: input.stages,
        seconds: (input.now() - started) / 1000,
        cpuSeconds: cpuBefore === null || cpuAfter === null ? null : cpuAfter - cpuBefore,
        anonPeakBytes,
      },
    };
  } finally {
    clearInterval(sampling);
  }
}

/**
 * One line per wave: its stages, its time, the cores it kept busy on average against the cores the
 * run may use, and its anonymous memory peak.
 */
export function formatWaveUsage(
  waves: readonly WaveUsage[],
  cores: number | null,
): string[] {
  return waves.map((wave, index) => {
    const busy =
      wave.cpuSeconds === null
        ? 'cpu not measured here'
        : `cpu ${wave.cpuSeconds.toFixed(1)}s = ${(wave.cpuSeconds / Math.max(wave.seconds, 0.001)).toFixed(2)}${cores === null ? '' : ` of ${cores}`} cores`;
    const anon =
      wave.anonPeakBytes === null
        ? 'anon not measured here'
        : `anon peak ${(wave.anonPeakBytes / 1024 ** 3).toFixed(2)} GiB`;
    return `  wave ${index} ${wave.seconds.toFixed(1).padStart(7)}s  ${busy}  ${anon}  (${wave.stages.join(', ')})`;
  });
}
