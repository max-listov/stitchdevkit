import os from 'node:os';
import { cgroupMemoryLimitMb } from '../../../src/cgroup-memory-limit.ts';
import { WAVE_CONCURRENCY_ENV } from '../../../src/wave-runner.ts';
import type { ShardMemoryProfile } from './bun-test-shard-memory.ts';
import type { HeldNodeRun } from './held-run.ts';
import { readNodeRunQueuePolicy } from './run-queue-policy.ts';

/*
 * How many shards `--shards auto` runs: as many as the CPU budget allows and the memory envelope
 * holds. What one shard weighs is declared (`--shard-memory-mb`), measured by the last run of the
 * same command (its heaviest shard, so a file that starts compilers weighs in), or assumed until a
 * run has measured it. The decision is printed with its numbers.
 */

/** A shard nothing has measured yet: a `bun test` process with a packed install or a compiler in it. */
const ASSUMED_SHARD_MEMORY_MB = 2_048;
const AUTO_SHARD_CAP = 8;
/** What the runner that starts the shards keeps for itself inside the envelope. */
const RUNNER_RESERVE_MB = 256;
/** No shard weighs less than a `bun test` process does on its own, whatever a short run measured. */
const MEASURED_FLOOR_MB = 256;
/** A measured peak is a lower bound of the next run's: fewer shards hold more files each. */
const MEASURED_MARGIN = 1.25;

type ShardMemorySource = 'declared' | 'measured' | 'measured-unfinished' | 'assumed';

/** What one shard is taken to weigh, and why. */
export interface ShardMemoryNeed {
  mb: number;
  source: ShardMemorySource;
  /** A measured run that did not finish had this many shards; the next one has fewer. */
  belowShards?: number;
}

/** The weight of one shard from a declaration, the last measured run, or the assumption. */
export function shardMemoryNeed(input: {
  declaredMb?: number | undefined;
  profile: ShardMemoryProfile | null;
}): ShardMemoryNeed {
  if (input.declaredMb !== undefined) return { mb: input.declaredMb, source: 'declared' };
  const heaviest = Math.max(0, ...(input.profile?.shardPeakMb ?? []));
  if (input.profile === null || heaviest === 0)
    return { mb: ASSUMED_SHARD_MEMORY_MB, source: 'assumed' };
  const mb = Math.max(MEASURED_FLOOR_MB, Math.ceil(heaviest * MEASURED_MARGIN));
  return input.profile.complete
    ? { mb, source: 'measured' }
    : { mb, source: 'measured-unfinished', belowShards: input.profile.shards };
}

export interface AutoShardBudgetInput {
  readonly cpuPercent: number | null;
  readonly memoryLimitMb: number | null;
  readonly availableParallelism: number;
  readonly concurrentRuns: number;
  readonly waveConcurrency: number;
  readonly shardMemory: ShardMemoryNeed;
  /** The test files the command runs, when they can be counted: a shard past the last has nothing to run. */
  readonly testFiles?: number | null;
  /** The most shards the project lets run beside each other, whatever the machine could hold. */
  readonly maxShards?: number | undefined;
}

/** Pure shard-count decision for `--shards auto`, bounded by CPU, the memory envelope, concurrency and the files. */
export function computeAutoShardCount(input: AutoShardBudgetInput): number {
  const wave = Math.max(1, Math.floor(input.waveConcurrency));
  const runs = Math.max(1, Math.floor(input.concurrentRuns));
  const halfCores = Math.max(1, Math.floor(input.availableParallelism * 0.5));
  const memoryShards =
    input.memoryLimitMb === null
      ? AUTO_SHARD_CAP
      : Math.floor((input.memoryLimitMb - RUNNER_RESERVE_MB) / input.shardMemory.mb);
  const base =
    input.memoryLimitMb !== null || input.cpuPercent !== null
      ? Math.min(
          input.cpuPercent !== null
            ? Math.max(1, Math.floor(input.cpuPercent / 100))
            : halfCores,
          memoryShards,
        )
      : Math.floor(Math.min(halfCores, AUTO_SHARD_CAP) / runs);
  const unfinished =
    input.shardMemory.belowShards === undefined
      ? AUTO_SHARD_CAP
      : input.shardMemory.belowShards - 1;
  const files = input.testFiles ?? AUTO_SHARD_CAP;
  return Math.max(
    1,
    Math.min(
      AUTO_SHARD_CAP,
      input.maxShards ?? AUTO_SHARD_CAP,
      unfinished,
      files,
      Math.floor(base / wave),
    ),
  );
}

/** The count `--shards auto` chose, with what it was chosen from. */
interface AutoShardDecision {
  shards: number;
  memoryLimitMb: number | null;
  shardMemory: ShardMemoryNeed;
  testFiles: number | null;
  maxShards?: number | undefined;
}

/** Resolve `--shards auto` from cgroup limits, held scope budget, queue policy, wave concurrency and shard weight. */
export async function resolveAutoShardCount(input: {
  held?: HeldNodeRun | null;
  requestedMemoryMb?: number;
  grantedMemoryMb?: number | null;
  shardMemory: ShardMemoryNeed;
  testFiles?: number | null;
  maxShards?: number | undefined;
  environment?: Readonly<Record<string, string | undefined>>;
  profileFile?: string;
  availableParallelism?: number;
  readCgroupMemoryLimitMb?: () => Promise<number | null>;
  readQueuePolicy?: typeof readNodeRunQueuePolicy;
}): Promise<AutoShardDecision> {
  const env = input.environment ?? Bun.env;
  const cgroupMb = await (input.readCgroupMemoryLimitMb ?? cgroupMemoryLimitMb)();
  const limits = [input.requestedMemoryMb, input.grantedMemoryMb, cgroupMb].filter(
    (v): v is number => v !== null && v !== undefined && Number.isFinite(v) && v > 0,
  );
  const memoryLimitMb = limits.length > 0 ? Math.min(...limits) : null;
  const cpuPercent = input.held?.cpuPercent ?? null;
  // tolerates: absent or unreadable queue policy falls back to single-run shard sizing.
  const queue =
    memoryLimitMb === null && cpuPercent === null
      ? await (input.readQueuePolicy ?? readNodeRunQueuePolicy)(
          input.profileFile,
          env,
        ).catch(() => null)
      : null;
  const rawWave = env[WAVE_CONCURRENCY_ENV]?.trim() ?? '';
  return {
    shards: computeAutoShardCount({
      cpuPercent,
      memoryLimitMb,
      availableParallelism: input.availableParallelism ?? os.availableParallelism(),
      concurrentRuns: queue?.concurrentRuns ?? 1,
      waveConcurrency: /^[1-9]\d*$/u.test(rawWave) ? Number(rawWave) : 1,
      shardMemory: input.shardMemory,
      testFiles: input.testFiles ?? null,
      maxShards: input.maxShards,
    }),
    memoryLimitMb,
    shardMemory: input.shardMemory,
    testFiles: input.testFiles ?? null,
    maxShards: input.maxShards,
  };
}

const SOURCE_WORDS: Record<ShardMemorySource, string> = {
  declared: 'declared',
  measured: 'measured by the last run',
  'measured-unfinished': 'measured by the last run, which did not finish',
  assumed: 'assumed until a run measures it',
};

/** `→ shards: N (envelope …, per shard …)`, the line `--shards auto` prints before it starts. */
export function describeAutoShardDecision(decision: AutoShardDecision): string {
  const envelope =
    decision.memoryLimitMb === null
      ? 'no envelope'
      : `envelope ${decision.memoryLimitMb} MiB`;
  const below =
    decision.shardMemory.belowShards === undefined
      ? ''
      : `, fewer than its ${decision.shardMemory.belowShards}`;
  const files =
    decision.testFiles === null ? '' : `, ${testFilesWords(decision.testFiles)}`;
  const most =
    decision.maxShards === undefined ? '' : `, at most ${decision.maxShards} asked`;
  return `→ shards: ${decision.shards} (${envelope}, per shard ${decision.shardMemory.mb} MiB ${SOURCE_WORDS[decision.shardMemory.source]}${below}${files}${most})`;
}

export const testFilesWords = (files: number): string =>
  `${files} test file${files === 1 ? '' : 's'}`;

/**
 * An explicit `--shards N` past the files the command runs: the shards that would have nothing
 * to run are not started, and the line says so. `null` when every requested shard has a file.
 */
export function boundRequestedShards(
  requested: number,
  testFiles: number | null,
): { shards: number; line: string } | null {
  if (testFiles === null || requested <= Math.max(1, testFiles)) return null;
  const shards = Math.max(1, testFiles);
  return {
    shards,
    line: `→ shards: ${shards} (${requested} requested, ${testFilesWords(testFiles)})`,
  };
}
