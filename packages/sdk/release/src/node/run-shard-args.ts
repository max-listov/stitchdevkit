import type { RunProgressKind } from '../../../src/run-progress-contract.ts';
import { type RunTasks, runTaskList } from '../run/run-description.ts';
import type { RunArguments, ShardCountSpec } from './run-place-args.ts';

/* What a sharded run is told, and how it says it again inside the scope it was given. */

/** True when `--pass-with-no-tests` is present among the `bun test` flags before an inner `--`. */
export function hasPassWithNoTestsFlag(argv: readonly string[]): boolean {
  for (let index = 2; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined || token === '--') break;
    if (token === '--pass-with-no-tests') return true;
  }
  return false;
}

/** What a sharded run is told beside its count and its command. */
export type ShardOptions = Pick<
  RunArguments,
  'shardMemoryMb' | 'compilerMemoryMb' | 'maxShards' | 'alone'
>;

/** The options of a sharded run, to be handed on as they are. */
export function shardOptionsOf(input: ShardOptions): ShardOptions {
  const { shardMemoryMb, compilerMemoryMb, maxShards, alone } = input;
  return { shardMemoryMb, compilerMemoryMb, maxShards, alone };
}

/** Serialize sharded run arguments for single-scope re-entry inside a granted systemd scope. */
export function formatShardReentryArgs(
  input: {
    label: string;
    kind: RunProgressKind;
    projectId?: string;
    task?: RunTasks;
    memoryMb?: number;
    shards: ShardCountSpec;
    argv: readonly [string, ...string[]];
  } & ShardOptions,
): string[] {
  return [
    '--label',
    input.label,
    '--kind',
    input.kind,
    ...(input.projectId ? ['--project', input.projectId] : []),
    ...runTaskList(input.task).flatMap((task) => ['--task', task]),
    ...(input.memoryMb === undefined ? [] : ['--memory-mb', String(input.memoryMb)]),
    '--shards',
    String(input.shards),
    ...(input.shardMemoryMb === undefined
      ? []
      : ['--shard-memory-mb', String(input.shardMemoryMb)]),
    ...(input.compilerMemoryMb === undefined
      ? []
      : ['--compiler-memory-mb', String(input.compilerMemoryMb)]),
    ...(input.maxShards === undefined ? [] : ['--max-shards', String(input.maxShards)]),
    ...(input.alone ?? []).flatMap((file) => ['--alone', file]),
    '--',
    ...input.argv,
  ];
}
