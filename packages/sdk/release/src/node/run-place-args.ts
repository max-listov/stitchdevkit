import path from 'node:path';
import { z } from 'zod';
import {
  type RunProgressKind,
  RunProgressKindSchema,
} from '../../../src/run-progress-contract.ts';
import { NodeNamedRunSchema } from '../run/named-run-contract.ts';
import { RunTaskSchema } from '../run/run-origin.ts';
import {
  type CountedProgress,
  PROGRESS_FLAGS,
  parseCountedProgress,
} from './counted-progress.ts';
import type { NodeRunWait } from './run-line.ts';

export type ShardCountSpec = 'auto' | number;

export interface RunArguments {
  label: string;
  projectId?: string;
  kind: RunProgressKind;
  task?: string;
  memoryMb?: number;
  attempts?: number;
  shards?: ShardCountSpec;
  /** What one shard weighs, declared, for `--shards auto`; measured by the last run otherwise. */
  shardMemoryMb?: number;
  /** What one compiler place weighs, declared; measured by the last run otherwise. */
  compilerMemoryMb?: number;
  observeOnly?: true;
  wait?: NodeRunWait;
  planPath?: string;
  /** How the command says how far it is, when its own lines are its steps. */
  progress?: CountedProgress;
  argv?: [string, ...string[]];
}

/** Format usage text for `devkit-run` or `devkit run` from one shared source of truth. */
export function formatRunUsage(command: 'devkit-run' | 'devkit run'): string {
  return (
    `Usage: ${command} --label <name> --kind <quality|gate|verify|release|build|test|acceptance> [--project <id>] [--task <reference>] [--memory-mb <mib>] [--attempts <2-5>] [--shards <N|auto>] [--shard-memory-mb <mib>] [--compiler-memory-mb <mib>] [--wait <seconds> | --no-wait | --observe-only] (--plan <file.json|-> | [--progress-match <regexp> (--progress-total <n> [--progress-name <name>] | --progress-steps <a,b,…>)] -- <command> [arguments…])\n` +
    `       ${command} history [--label <name>] — how long the last runs and their steps took\n` +
    'Note: omit --project inside a repository with .passport.json — DevKit reads identity.project automatically.'
  );
}

const USAGE = formatRunUsage('devkit-run');
const LABEL = /^[a-z0-9][a-z0-9-]{0,47}$/u;
export const RunLabelSchema = z.string().regex(LABEL);
export const RunProjectSchema = NodeNamedRunSchema.shape.projectId.unwrap();
export const RUN_MEMORY_MB_MAX = 9_999_999;
export const RUN_WAIT_SECONDS_MAX = 999_999;
const CONFLICTING_SHARD_FLAGS = new Set([
  '--shard',
  '--timings',
  '--update-timings',
  '--parallel',
  '--reporter-outfile',
  '--coverage',
  '--coverage-reporter',
  '--coverage-dir',
  '--watch',
]);

function parseShardCount(value: string | undefined): ShardCountSpec | null {
  if (value === 'auto') return 'auto';
  if (value === undefined || !/^[1-9]\d?$/u.test(value)) return null;
  const parsed = Number(value);
  return parsed >= 1 && parsed <= 32 ? parsed : null;
}

function findConflictingShardFlag(argv: readonly string[]): string | null {
  for (let index = 2; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined || token === '--') break;
    const equals = token.indexOf('=');
    const name = equals === -1 ? token : token.slice(0, equals);
    const inlineValue = equals === -1 ? undefined : token.slice(equals + 1);
    if (CONFLICTING_SHARD_FLAGS.has(name)) return token;
    if (name === '--reporter' && (inlineValue ?? argv[index + 1]) === 'junit') {
      return inlineValue === undefined ? '--reporter junit' : token;
    }
  }
  return null;
}

function validateShardedBunTestCommand(argv: readonly [string, ...string[]]): void {
  const [head, second] = argv;
  if ((path.basename(head) !== 'bun' && head !== process.execPath) || second !== 'test') {
    throw new Error(`${USAGE}\n--shards requires a "bun test" command`);
  }
  const conflict = findConflictingShardFlag(argv);
  if (conflict !== null) {
    throw new Error(
      `${USAGE}\n--shards conflicts with "${conflict}" in the bun test command`,
    );
  }
}

/** True when `--pass-with-no-tests` is present among the `bun test` flags before an inner `--`. */
export function hasPassWithNoTestsFlag(argv: readonly string[]): boolean {
  for (let index = 2; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined || token === '--') break;
    if (token === '--pass-with-no-tests') return true;
  }
  return false;
}

/** Serialize sharded run arguments for single-scope re-entry inside a granted systemd scope. */
export function formatShardReentryArgs(input: {
  label: string;
  kind: RunProgressKind;
  projectId?: string;
  task?: string;
  memoryMb?: number;
  shards: ShardCountSpec;
  shardMemoryMb?: number;
  compilerMemoryMb?: number;
  argv: readonly [string, ...string[]];
}): string[] {
  return [
    '--label',
    input.label,
    '--kind',
    input.kind,
    ...(input.projectId ? ['--project', input.projectId] : []),
    ...(input.task ? ['--task', input.task] : []),
    ...(input.memoryMb === undefined ? [] : ['--memory-mb', String(input.memoryMb)]),
    '--shards',
    String(input.shards),
    ...(input.shardMemoryMb === undefined
      ? []
      : ['--shard-memory-mb', String(input.shardMemoryMb)]),
    ...(input.compilerMemoryMb === undefined
      ? []
      : ['--compiler-memory-mb', String(input.compilerMemoryMb)]),
    '--',
    ...input.argv,
  ];
}

/** Everything before `--` is this command's; everything after it is the run, word for word. */
export function parseRunArguments(args: readonly string[]): RunArguments {
  const separator = args.indexOf('--');
  if (separator === -1 && !args.includes('--plan'))
    throw new Error(`${USAGE}\nthe command follows "--"`);
  const own = separator === -1 ? args : args.slice(0, separator);
  const commandPart = separator === -1 ? [] : args.slice(separator + 1);
  let label: string | undefined;
  let projectId: string | undefined;
  let kind: RunProgressKind | undefined;
  let task: string | undefined;
  let memoryMb: number | undefined;
  let attempts: number | undefined;
  let shards: ShardCountSpec | undefined;
  let shardMemoryMb: number | undefined;
  let compilerMemoryMb: number | undefined;
  let planPath: string | undefined;
  let observeOnly = false;
  let wait: NodeRunWait | undefined;
  const progressFlags = new Map<string, string>();
  for (let index = 0; index < own.length; index++) {
    const name = own[index];
    if (name === '--observe-only') {
      observeOnly = true;
      continue;
    }
    if (name === '--no-wait') {
      if (wait) throw new Error(`${USAGE}\n--wait and --no-wait are one choice`);
      wait = { seconds: 0 };
      continue;
    }
    const value = own[++index];
    if (name !== undefined && PROGRESS_FLAGS.has(name)) {
      if (value === undefined) throw new Error(`${USAGE}\n${name} needs a value`);
      progressFlags.set(name, value);
      continue;
    }
    if (name === '--label' && value && RunLabelSchema.safeParse(value).success)
      label = value;
    else if (name === '--project' && value && RunProjectSchema.safeParse(value).success)
      projectId = value;
    else if (name === '--kind' && value && RunProgressKindSchema.safeParse(value).success)
      kind = RunProgressKindSchema.parse(value);
    else if (name === '--task' && value && RunTaskSchema.safeParse(value).success)
      task = value;
    else if (name === '--attempts' && value && /^[2-5]$/u.test(value))
      attempts = Number(value);
    else if (name === '--shards' && parseShardCount(value) !== null)
      shards = parseShardCount(value) ?? undefined;
    else if (
      name === '--memory-mb' &&
      value &&
      /^[1-9]\d{0,6}$/u.test(value) &&
      Number(value) <= RUN_MEMORY_MB_MAX
    )
      memoryMb = Number(value);
    else if (
      name === '--shard-memory-mb' &&
      value &&
      /^[1-9]\d{0,6}$/u.test(value) &&
      Number(value) <= RUN_MEMORY_MB_MAX
    )
      shardMemoryMb = Number(value);
    else if (
      name === '--compiler-memory-mb' &&
      value &&
      /^[1-9]\d{0,6}$/u.test(value) &&
      Number(value) <= RUN_MEMORY_MB_MAX
    )
      compilerMemoryMb = Number(value);
    else if (name === '--plan' && value && value.length > 0) planPath = value;
    else if (
      name === '--wait' &&
      value &&
      /^[1-9]\d{0,5}$/u.test(value) &&
      Number(value) <= RUN_WAIT_SECONDS_MAX
    ) {
      if (wait) throw new Error(`${USAGE}\n--wait and --no-wait are one choice`);
      wait = { seconds: Number(value) };
    } else {
      throw new Error(
        `${USAGE}\nrefused: ${[name, value].filter((part) => part !== undefined).join(' ')}; --label and --project use lower-case letters, digits and hyphens, --kind is one of ${RunProgressKindSchema.options.join('|')}, --task is a reference without spaces, --memory-mb, --shard-memory-mb and --compiler-memory-mb are whole numbers of MiB, --attempts is 2 to 5, --shards is auto or 1 to 32, --wait is a whole number of seconds`,
      );
    }
  }
  if (label === undefined) throw new Error(`${USAGE}\n--label names the run`);
  if (kind === undefined)
    throw new Error(
      `run-kind-missing: --kind says what the run is, one of ${RunProgressKindSchema.options.join('|')}\n${USAGE}`,
    );
  if (attempts !== undefined && (planPath !== undefined || observeOnly))
    throw new Error(`${USAGE}\n--attempts repeats a command that holds a place`);
  if (shards !== undefined && planPath !== undefined)
    throw new Error(`${USAGE}\n--shards and --plan are mutually exclusive`);
  if (shardMemoryMb !== undefined && shards !== 'auto')
    throw new Error(`${USAGE}\n--shard-memory-mb sizes --shards auto`);
  if (shards !== undefined && attempts !== undefined)
    throw new Error(`${USAGE}\n--shards and --attempts are mutually exclusive`);
  if (observeOnly && wait)
    throw new Error(
      `${USAGE}\n--observe-only takes no place, so it neither waits nor refuses`,
    );
  if (observeOnly && memoryMb !== undefined)
    throw new Error(
      `${USAGE}\n--observe-only takes no place, so --memory-mb does not apply`,
    );
  if (compilerMemoryMb !== undefined && (planPath !== undefined || observeOnly))
    throw new Error(
      `${USAGE}\n--compiler-memory-mb sizes the compiler places of one command that holds a place`,
    );
  if (planPath !== undefined && separator !== -1)
    throw new Error(`${USAGE}\n--plan and "-- <command>" are mutually exclusive`);
  let progress: CountedProgress | null;
  try {
    progress = parseCountedProgress(progressFlags);
  } catch (error) {
    throw new Error(
      `${USAGE}\n${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (progress !== null && (planPath !== undefined || shards !== undefined))
    throw new Error(`${USAGE}\n--progress-match counts the lines of one command`);
  const base: RunArguments = {
    label,
    ...(projectId ? { projectId } : {}),
    kind,
    ...(task ? { task } : {}),
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(observeOnly ? { observeOnly: true } : {}),
    ...(wait ? { wait } : {}),
  };
  if (planPath !== undefined) return { ...base, planPath };
  if (separator === -1) throw new Error(`${USAGE}\nthe command follows "--"`);
  const [head, ...rest] = commandPart;
  if (head === undefined) throw new Error(`${USAGE}\nno command follows "--"`);
  const argv: [string, ...string[]] = [head, ...rest];
  if (shards !== undefined) validateShardedBunTestCommand(argv);
  return {
    ...base,
    ...(attempts ? { attempts } : {}),
    ...(progress ? { progress } : {}),
    ...(shards !== undefined ? { shards } : {}),
    ...(shardMemoryMb !== undefined ? { shardMemoryMb } : {}),
    ...(compilerMemoryMb !== undefined ? { compilerMemoryMb } : {}),
    argv,
  };
}
