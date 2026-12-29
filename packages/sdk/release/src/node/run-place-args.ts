import { z } from 'zod';
import { programNameOf } from '../../../src/process-names.ts';
import {
  type RunProgressKind,
  RunProgressKindSchema,
} from '../../../src/run-progress-contract.ts';
import type { RunFacts } from '../../../src/run-record.ts';
import { type OutOfTurnWord, OutOfTurnWordSchema } from '../../../src/run-times.ts';
import { OffsetInstantSchema } from '../../../src/wire-primitives.ts';
import { DeliveryNameSchema } from '../run/delivery-contract.ts';
import { NodeNamedRunSchema } from '../run/named-run-contract.ts';
import {
  MOST_RUN_TASKS,
  parseStepNames,
  type RunTasks,
  runTaskList,
} from '../run/run-description.ts';
import { normalizeRunNeeds, RunResourceNameSchema } from '../run/run-needs.ts';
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
  /** One task, or all of them when `--task` stood several times. */
  task?: RunTasks;
  /** When its code was taken, and whether its steps say which of them failed. */
  facts?: RunFacts;
  /** The deliveries it is a part of, by product or id. */
  deliveries?: readonly string[];
  /** The parts of the run by name; nothing counts them. */
  steps?: readonly string[];
  memoryMb?: number;
  attempts?: number;
  shards?: ShardCountSpec;
  /** What one shard weighs, declared, for `--shards auto`; measured by the last run otherwise. */
  shardMemoryMb?: number;
  /** The most shards `--shards auto` starts, whatever the machine could hold. */
  maxShards?: number;
  /** Test files that run after the shards, in one process, with nothing of the run beside them. */
  alone?: readonly string[];
  /** What one compiler place weighs, declared; measured by the last run otherwise. */
  compilerMemoryMb?: number;
  observeOnly?: true;
  /** How long a run of kind `wait` waits; every wait has one, and nothing else does. */
  deadlineSeconds?: number;
  wait?: NodeRunWait;
  /** The word that lets this one run start out of turn. */
  outOfTurn?: OutOfTurnWord;
  /** Exclusive shared resources this run waits for before taking a place. */
  needs?: readonly string[];
  planPath?: string;
  /** How the command says how far it is, when its own lines are its steps. */
  progress?: CountedProgress;
  argv?: [string, ...string[]];
}

export const RUN_USAGE =
  'Usage: devkit run --label <name> --kind <quality|gate|verify|release|build|test|acceptance> [--project <id>] [--task <reference>]… [--delivery <product>]… [--sources-at <instant>] [--steps <a,b,…>] [--memory-mb <mib>] [--needs <resource>]… [--attempts <2-5>] [--shards <N|auto>] [--max-shards <N>] [--alone <test file>]… [--shard-memory-mb <mib>] [--compiler-memory-mb <mib>] [--wait <seconds> | --no-wait | --observe-only] [--out-of-turn <words> --source <message or recording> [--once]] (--plan <file.json|-> | [--progress-match <regexp> (--progress-total <n> [--progress-name <name>] | --progress-steps <a,b,…> [--progress-failed <regexp>])] -- <command> [arguments…])\n' +
  '       devkit run --label <name> --kind wait --deadline <seconds> [--project <id>] [--task <reference>]… [--progress-match …] -- <command> [arguments…]\n' +
  '         — wait for what happens elsewhere: takes no place, exits 124 when the deadline comes first\n' +
  '       --out-of-turn: only by the word of the person the machine belongs to, in their words; the run starts at once, beside the others, when its memory fits. The word is good for every run of the project for 8 hours, one at a time; --once when it was said of one run\n' +
  '       --sources-at: when the code it runs on was taken, for a run on a build made earlier (2026-01-31T10:00:00Z); tasks that wait for the run and were written later are left to the next one\n' +
  '       --delivery: the open delivery of this product it is a part of (devkit delivery start <product>)\n' +
  '       devkit run history [--label <name>] — how long the last runs and their steps took\n' +
  'Note: omit --project inside a repository with .passport.json — DevKit reads identity.project automatically.';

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
  if ((programNameOf(head) !== 'bun' && head !== process.execPath) || second !== 'test') {
    throw new Error(`${RUN_USAGE}\n--shards requires a "bun test" command`);
  }
  const conflict = findConflictingShardFlag(argv);
  if (conflict !== null) {
    throw new Error(
      `${RUN_USAGE}\n--shards conflicts with "${conflict}" in the bun test command`,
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

/** The two halves of a word, or the refusal that names the one missing. */
function outOfTurnWord(
  words: string | undefined,
  source: string | undefined,
  once: boolean,
): OutOfTurnWord | undefined {
  if (words === undefined && source === undefined && !once) return undefined;
  if (words === undefined || words.trim() === '')
    throw new Error(
      `run-out-of-turn-words-required: --out-of-turn says in whose words the run may pass the line\n${RUN_USAGE}`,
    );
  if (source === undefined || source.trim() === '')
    throw new Error(
      `run-out-of-turn-source-required: --source names the message or recording with these words\n${RUN_USAGE}`,
    );
  const word = OutOfTurnWordSchema.safeParse({
    words,
    source,
    ...(once ? { once } : {}),
  });
  if (word.success) return word.data;
  throw new Error(
    `${RUN_USAGE}\n--out-of-turn and --source take up to 512 characters each`,
  );
}

function pastInstant(value: string): Date {
  const read = OffsetInstantSchema.safeParse(value);
  const at = new Date(value);
  if (!read.success || at.getTime() > Date.now())
    throw new Error(
      `${RUN_USAGE}\n--sources-at is a past instant with its offset, not ${value}`,
    );
  return at;
}

/** Everything before `--` is this command's; everything after it is the run, word for word. */
export function parseRunArguments(args: readonly string[]): RunArguments {
  const separator = args.indexOf('--');
  if (separator === -1 && !args.includes('--plan'))
    throw new Error(`${RUN_USAGE}\nthe command follows "--"`);
  const own = separator === -1 ? args : args.slice(0, separator);
  const commandPart = separator === -1 ? [] : args.slice(separator + 1);
  let label: string | undefined;
  let projectId: string | undefined;
  let kind: RunProgressKind | undefined;
  const tasks: string[] = [];
  const deliveries: string[] = [];
  let sourcesAt: Date | undefined;
  let steps: string[] | null | undefined;
  let memoryMb: number | undefined;
  let attempts: number | undefined;
  let shards: ShardCountSpec | undefined;
  let shardMemoryMb: number | undefined;
  let maxShards: number | undefined;
  const alone: string[] = [];
  const needs: string[] = [];
  let compilerMemoryMb: number | undefined;
  let planPath: string | undefined;
  let observeOnly = false;
  let wait: NodeRunWait | undefined;
  let deadlineSeconds: number | undefined;
  let words: string | undefined;
  let source: string | undefined;
  let once = false;
  const progressFlags = new Map<string, string>();
  for (let index = 0; index < own.length; index++) {
    const name = own[index];
    if (name === '--observe-only') {
      observeOnly = true;
      continue;
    }
    if (name === '--once') {
      once = true;
      continue;
    }
    if (name === '--no-wait') {
      if (wait) throw new Error(`${RUN_USAGE}\n--wait and --no-wait are one choice`);
      wait = { seconds: 0 };
      continue;
    }
    if (name === '--out-of-turn' || name === '--source') {
      /* A flag in place of the value is a value forgotten, and stays to be read as the flag it is. */
      const given = own[index + 1]?.startsWith('--') ? '' : (own[++index] ?? '');
      if (name === '--source') source = given;
      else words = given;
      continue;
    }
    const value = own[++index];
    if (name !== undefined && PROGRESS_FLAGS.has(name)) {
      if (value === undefined) throw new Error(`${RUN_USAGE}\n${name} needs a value`);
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
      tasks.push(value);
    else if (
      name === '--delivery' &&
      DeliveryNameSchema.safeParse(value).success &&
      value
    )
      deliveries.push(value);
    else if (name === '--sources-at' && value) sourcesAt = pastInstant(value);
    else if (name === '--steps' && value) steps = parseStepNames(value);
    else if (name === '--attempts' && value && /^[2-5]$/u.test(value))
      attempts = Number(value);
    else if (name === '--shards' && parseShardCount(value) !== null)
      shards = parseShardCount(value) ?? undefined;
    else if (name === '--max-shards' && typeof parseShardCount(value) === 'number')
      maxShards = Number(value);
    else if (name === '--alone' && value && !value.startsWith('-')) alone.push(value);
    else if (
      name === '--needs' &&
      value &&
      RunResourceNameSchema.safeParse(value).success
    )
      needs.push(value);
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
      if (wait) throw new Error(`${RUN_USAGE}\n--wait and --no-wait are one choice`);
      wait = { seconds: Number(value) };
    } else if (
      name === '--deadline' &&
      value &&
      /^[1-9]\d{0,5}$/u.test(value) &&
      Number(value) <= RUN_WAIT_SECONDS_MAX
    ) {
      deadlineSeconds = Number(value);
    } else {
      throw new Error(
        `${RUN_USAGE}\nrefused: ${[name, value].filter((part) => part !== undefined).join(' ')}; --label, --project and --needs use lower-case letters, digits and hyphens, --kind is one of ${RunProgressKindSchema.options.join('|')}, --task is a reference without spaces, --memory-mb, --shard-memory-mb and --compiler-memory-mb are whole numbers of MiB, --attempts is 2 to 5, --shards is auto or 1 to 32, --max-shards is 1 to 32, --alone is the path of a test file, --wait and --deadline are whole numbers of seconds`,
      );
    }
  }
  if (label === undefined) throw new Error(`${RUN_USAGE}\n--label names the run`);
  if (steps === null)
    throw new Error(`${RUN_USAGE}\n--steps are different names of 1 to 200 characters`);
  const taskList = runTaskList(tasks);
  if (taskList.length > MOST_RUN_TASKS)
    throw new Error(`${RUN_USAGE}\n--task names at most ${MOST_RUN_TASKS} tasks`);
  if (steps !== undefined) {
    const [own] = [
      kind === 'wait' && '--kind wait takes no place',
      observeOnly && '--observe-only takes no place',
      planPath !== undefined && '--plan has steps of its own',
      shards !== undefined && '--shards has steps of its own',
      progressFlags.size > 0 && '--progress-match counts the steps it names',
    ].filter((reason) => typeof reason === 'string');
    if (own !== undefined)
      throw new Error(`${RUN_USAGE}\n${own}, so --steps does not apply`);
  }
  if (kind === undefined)
    throw new Error(
      `run-kind-missing: --kind says what the run is, one of ${RunProgressKindSchema.options.join('|')}\n${RUN_USAGE}`,
    );
  const outOfTurn = outOfTurnWord(words, source, once);
  if (outOfTurn && (observeOnly || attempts !== undefined))
    throw new Error(
      `${RUN_USAGE}\n--out-of-turn starts one run in one place, so ${observeOnly ? '--observe-only' : '--attempts'} does not apply`,
    );
  if (kind === 'wait') {
    if (deadlineSeconds === undefined)
      throw new Error(
        `wait-deadline-missing: --deadline <seconds> says how long to wait\n${RUN_USAGE}`,
      );
    const [refused] = [
      observeOnly && '--observe-only',
      wait && (wait.seconds === 0 ? '--no-wait' : '--wait'),
      memoryMb !== undefined && '--memory-mb',
      attempts !== undefined && '--attempts',
      shards !== undefined && '--shards',
      shardMemoryMb !== undefined && '--shard-memory-mb',
      maxShards !== undefined && '--max-shards',
      alone.length > 0 && '--alone',
      needs.length > 0 && '--needs',
      compilerMemoryMb !== undefined && '--compiler-memory-mb',
      planPath !== undefined && '--plan',
      outOfTurn !== undefined && '--out-of-turn',
    ].filter((flag) => typeof flag === 'string');
    if (refused !== undefined)
      throw new Error(
        `${RUN_USAGE}\n--kind wait does no work and takes no place, so ${refused} does not apply`,
      );
  } else if (deadlineSeconds !== undefined)
    throw new Error(
      `${RUN_USAGE}\n--deadline ends a wait (--kind wait); --wait limits the time in the line for a place`,
    );
  if (attempts !== undefined && (planPath !== undefined || observeOnly))
    throw new Error(`${RUN_USAGE}\n--attempts repeats a command that holds a place`);
  if (shards !== undefined && planPath !== undefined)
    throw new Error(`${RUN_USAGE}\n--shards and --plan are mutually exclusive`);
  if (shardMemoryMb !== undefined && shards !== 'auto')
    throw new Error(`${RUN_USAGE}\n--shard-memory-mb sizes --shards auto`);
  if (maxShards !== undefined && shards !== 'auto')
    throw new Error(`${RUN_USAGE}\n--max-shards limits --shards auto`);
  if (alone.length > 0 && shards === undefined)
    throw new Error(
      `${RUN_USAGE}\n--alone keeps a test file away from the shards of --shards`,
    );
  if (shards !== undefined && attempts !== undefined)
    throw new Error(`${RUN_USAGE}\n--shards and --attempts are mutually exclusive`);
  if (observeOnly && wait)
    throw new Error(
      `${RUN_USAGE}\n--observe-only takes no place, so it neither waits nor refuses`,
    );
  if (observeOnly && memoryMb !== undefined)
    throw new Error(
      `${RUN_USAGE}\n--observe-only takes no place, so --memory-mb does not apply`,
    );
  if (observeOnly && needs.length > 0)
    throw new Error(
      `${RUN_USAGE}\n--observe-only takes no place, so --needs does not apply`,
    );
  let normalizedNeeds: string[] | undefined;
  if (needs.length > 0) {
    try {
      normalizedNeeds = normalizeRunNeeds(needs);
    } catch {
      throw new Error(`${RUN_USAGE}\n--needs accepts at most 8 distinct resources`);
    }
  }
  if (compilerMemoryMb !== undefined && (planPath !== undefined || observeOnly))
    throw new Error(
      `${RUN_USAGE}\n--compiler-memory-mb sizes the compiler places of one command that holds a place`,
    );
  if (planPath !== undefined && separator !== -1)
    throw new Error(`${RUN_USAGE}\n--plan and "-- <command>" are mutually exclusive`);
  let progress: CountedProgress | null;
  try {
    progress = parseCountedProgress(progressFlags);
  } catch (error) {
    throw new Error(
      `${RUN_USAGE}\n${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (progress !== null && (planPath !== undefined || shards !== undefined))
    throw new Error(`${RUN_USAGE}\n--progress-match counts the lines of one command`);
  const facts: RunFacts = {
    ...(sourcesAt ? { sourcesAt } : {}),
    ...(progress?.named && progress.failed === null ? { stepsJudged: false } : {}),
  };
  const [first, ...others] = taskList;
  const base: RunArguments = {
    label,
    ...(projectId ? { projectId } : {}),
    kind,
    ...(first === undefined ? {} : { task: others.length === 0 ? first : taskList }),
    ...(Object.keys(facts).length > 0 ? { facts } : {}),
    ...(deliveries.length > 0 ? { deliveries } : {}),
    ...(steps ? { steps } : {}),
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(observeOnly ? { observeOnly: true } : {}),
    ...(deadlineSeconds === undefined ? {} : { deadlineSeconds }),
    ...(wait ? { wait } : {}),
    ...(outOfTurn ? { outOfTurn } : {}),
    ...(normalizedNeeds ? { needs: normalizedNeeds } : {}),
  };
  if (planPath !== undefined) return { ...base, planPath };
  if (separator === -1) throw new Error(`${RUN_USAGE}\nthe command follows "--"`);
  const [head, ...rest] = commandPart;
  if (head === undefined) throw new Error(`${RUN_USAGE}\nno command follows "--"`);
  const argv: [string, ...string[]] = [head, ...rest];
  if (shards !== undefined) validateShardedBunTestCommand(argv);
  return {
    ...base,
    ...(attempts ? { attempts } : {}),
    ...(progress ? { progress } : {}),
    ...(shards !== undefined ? { shards } : {}),
    ...shardOptionsOf({
      shardMemoryMb,
      compilerMemoryMb,
      maxShards,
      alone: alone.length > 0 ? alone : undefined,
    }),
    argv,
  };
}
