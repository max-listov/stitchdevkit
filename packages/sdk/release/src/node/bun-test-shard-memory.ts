import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import {
  isProcessTreeMemorySupported,
  processTreeResidentBytes,
} from '../system/process-tree-memory.ts';

/*
 * The memory one shard of a `bun test` run takes, measured, so `--shards auto` sizes a run by what
 * its shards weigh rather than by how many files there are. A shard is a process tree: the
 * `bun test` process and whatever its tests start (a `tsc`, a packed install), including children
 * that run in a process group of their own. Each tree is sampled while it runs and its peak kept; the profile is written as the peaks grow, so a run the
 * kernel killed for memory still leaves what it had measured up to then.
 */

const MIB = 1_048_576;
/** How often the shards' memory is read; a compiler's peak lasts seconds, not milliseconds. */
const SAMPLE_INTERVAL_MS = 1_000;
/** A growing peak is written when it has grown this much since the last write. */
const WRITE_STEP_MB = 64;

export const ShardMemoryProfileSchema = z.strictObject({
  version: z.literal(1),
  /** How many shards the measured run had. */
  shards: z.number().int().positive(),
  /** The peak resident memory of each shard's process tree, in MiB. */
  shardPeakMb: z.array(z.number().int().nonnegative()),
  /** The run ended and wrote its last measurement; `false` is a run that was killed or stopped. */
  complete: z.boolean(),
});

export type ShardMemoryProfile = z.infer<typeof ShardMemoryProfileSchema>;

/**
 * Where the shard memory of one test command in one directory is kept: beside the timings cache,
 * under the same base, keyed by the cache (which names the directory) and the command's own
 * arguments, because another selection of files weighs differently.
 */
export function shardMemoryProfilePath(
  timingsCachePath: string,
  argv: readonly string[],
): string {
  return path.join(
    path.dirname(path.dirname(timingsCachePath)),
    'bun-test-shard-memory',
    `${sha256Hex(JSON.stringify([path.basename(timingsCachePath), argv.slice(1)]))}.json`,
  );
}

/** The profile at `file`, or `null` when there is none or it is not one. */
export async function readShardMemoryProfile(
  file: string,
  report?: (line: string) => void,
): Promise<ShardMemoryProfile | null> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    report?.(
      `→ shard memory profile ignored (${file}): ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
  const parsed = ShardMemoryProfileSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success) {
    report?.(`→ shard memory profile ignored (${file}): not a shard memory profile`);
    return null;
  }
  return parsed.data;
}

async function writeShardMemoryProfile(
  file: string,
  profile: ShardMemoryProfile,
): Promise<void> {
  await mkdirExactMode(path.dirname(file), { mode: 0o700, recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(profile)}\n`, { mode: 0o600 });
}

export interface ShardMemorySampler {
  /** The shard numbered `index` (from 1) runs as the process tree below `pid`. */
  track(index: number, pid: number): void;
  /** The shard has ended; its tree is read no more. */
  untrack(index: number): void;
  /**
   * Stop sampling and write the last profile, complete or not; the peaks in MiB, one per shard.
   * Only the first call writes, so an unfinished `finally` cannot overwrite a finished run.
   */
  finish(complete: boolean): Promise<number[]>;
}

/**
 * Sample the memory of `shards` shard trees every second until `finish`, writing the profile to
 * `file` as the peaks grow and once more, complete, at the end. A write that fails is said once and
 * the run goes on: the measurement serves the next run, never this one.
 */
export function sampleShardMemory(input: {
  shards: number;
  file: string | null;
  report: (line: string) => void;
  readTrees?: (roots: ReadonlySet<number>) => Promise<Map<number, number>>;
  intervalMs?: number;
  platform?: NodeJS.Platform;
}): ShardMemorySampler {
  const platform = input.platform ?? process.platform;
  if (input.readTrees === undefined && !isProcessTreeMemorySupported(platform)) {
    const zeros = (): number[] => Array.from({ length: input.shards }, () => 0);
    return {
      track: () => {},
      untrack: () => {},
      finish: async () => zeros(),
    };
  }
  const read =
    input.readTrees ??
    ((roots: ReadonlySet<number>) => processTreeResidentBytes(roots, { platform }));
  const peaks: number[] = Array.from({ length: input.shards }, () => 0);
  const tracked = new Map<number, number>();
  let written = 0;
  let writeFailed = false;
  let stopped = false;
  const profile = (complete: boolean): ShardMemoryProfile => ({
    version: 1,
    shards: input.shards,
    shardPeakMb: peaks.map((bytes) => Math.ceil(bytes / MIB)),
    complete,
  });
  const write = async (complete: boolean) => {
    if (input.file === null || writeFailed) return;
    try {
      await writeShardMemoryProfile(input.file, profile(complete));
    } catch (error) {
      writeFailed = true;
      input.report(
        `→ shard memory profile not written (${input.file}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  const sample = async () => {
    if (tracked.size === 0) return;
    const roots = new Map([...tracked].map(([index, pid]) => [pid, index]));
    const sums = await read(new Set(roots.keys()));
    for (const [root, bytes] of sums) {
      const index = roots.get(root);
      if (index !== undefined && bytes > (peaks[index - 1] ?? 0))
        peaks[index - 1] = bytes;
    }
    const highest = Math.max(...peaks) / MIB;
    if (highest - written >= WRITE_STEP_MB) {
      written = highest;
      await write(false);
    }
  };
  let pending: Promise<void> = Promise.resolve();
  const sampleNow = () => {
    if (stopped) return;
    pending = pending.then(sample).catch((error: unknown) => {
      // tolerates: a sample the process table refused is one reading fewer; the run is not the sampler's.
      input.report(
        `→ shard memory sample failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  };
  const timer = setInterval(sampleNow, input.intervalMs ?? SAMPLE_INTERVAL_MS);
  return {
    /* Read at once too: a shard shorter than the interval is still measured. */
    track: (index, pid) => {
      tracked.set(index, pid);
      sampleNow();
    },
    untrack: (index) => {
      tracked.delete(index);
    },
    finish: async (complete) => {
      if (!stopped) {
        stopped = true;
        clearInterval(timer);
        await pending;
        await write(complete);
      }
      return profile(complete).shardPeakMb;
    },
  };
}
