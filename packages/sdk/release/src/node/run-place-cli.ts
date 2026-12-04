#!/usr/bin/env bun
import { signalExitStatus } from '../../../src/command.ts';
import {
  type RunProgressKind,
  RunProgressKindSchema,
} from '../../../src/run-progress-contract.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import { withNamedRun } from '../run/named-run.ts';
import { NodeNamedRunSchema } from '../run/named-run-contract.ts';
import { describeOutsideQueue, type OutsideQueueEntry } from '../run/outside-queue.ts';
import { watchOutsideQueue } from '../run/outside-queue-watch.ts';
import { RunTaskSchema } from '../run/run-origin.ts';
import { RunWorkloadError } from '../run/workload/errors.ts';
import { KernelFileLockTimeoutError } from '../system/kernel-file-lock.ts';
import type { NodeRunWait } from './run-line.ts';
import { NodeRunInterruptedError } from './run-place.ts';
import { runInNodePlace, runNodeRunCommand } from './run-place-command.ts';
import { readRunStepPlan, runStepPlanInNodePlace } from './run-step-plan.ts';
import {
  RUN_REFUSED_EXIT as REFUSED_EXIT,
  RUN_RUNTIME_MAX_SECONDS as RUNTIME_MAX_SECONDS,
} from './script-run.ts';
import { NodeStateLockTimeoutError } from './state-lock.ts';

const USAGE =
  'Usage: devkit-run --label <name> --kind <quality|gate|verify|release|build|test|acceptance> [--project <id>] [--task <reference>] [--memory-mb <mib>] [--attempts <2-5>] [--wait <seconds> | --no-wait | --observe-only] (--plan <file.json|-> | -- <command> [arguments…])\nNote: omit --project inside a repository with .passport.json — DevKit reads identity.project automatically.';

/** A command line that names no run: the caller's error, told apart from the command's own code. */
const USAGE_EXIT = 64;
/** The run was interrupted from the terminal while it waited for its place: what a shell reports for SIGINT. */
const INTERRUPTED_EXIT = 130;

interface RunArguments {
  label: string;
  projectId?: string;
  kind: RunProgressKind;
  task?: string;
  /** Optional smaller memory ceiling in MiB (bounded by the node envelope policy). */
  memoryMb?: number;
  /** How many times the command may run; each attempt after a failure stands in the line again. */
  attempts?: number;
  observeOnly?: true;
  wait?: NodeRunWait;
  planPath?: string;
  argv?: [string, ...string[]];
}

/** The label becomes part of a unit name and of every refusal that names this run. */
const LABEL = /^[a-z0-9][a-z0-9-]{0,47}$/u;
const ProjectSchema = NodeNamedRunSchema.shape.projectId.unwrap();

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
  let planPath: string | undefined;
  let observeOnly = false;
  let wait: NodeRunWait | undefined;
  for (let index = 0; index < own.length; index++) {
    const name = own[index];
    if (name === '--observe-only') {
      observeOnly = true;
      continue;
    }
    /* The run stands in the node's line by default; this asks for a taken place to be refused at once. */
    if (name === '--no-wait') {
      if (wait) throw new Error(`${USAGE}\n--wait and --no-wait are one choice`);
      wait = { seconds: 0 };
      continue;
    }
    const value = own[index + 1];
    index++;
    if (name === '--label' && value !== undefined && LABEL.test(value)) {
      label = value;
      continue;
    }
    if (
      name === '--project' &&
      value !== undefined &&
      ProjectSchema.safeParse(value).success
    ) {
      projectId = value;
      continue;
    }
    if (name === '--kind' && value !== undefined) {
      const parsedKind = RunProgressKindSchema.safeParse(value);
      if (parsedKind.success) {
        kind = parsedKind.data;
        continue;
      }
    }
    if (
      name === '--task' &&
      value !== undefined &&
      RunTaskSchema.safeParse(value).success
    ) {
      task = value;
      continue;
    }
    if (name === '--attempts' && value !== undefined && /^[2-5]$/u.test(value)) {
      attempts = Number(value);
      continue;
    }
    if (name === '--memory-mb' && value !== undefined && /^[1-9]\d{0,6}$/u.test(value)) {
      memoryMb = Number(value);
      continue;
    }
    if (name === '--plan' && value !== undefined && value.length > 0) {
      planPath = value;
      continue;
    }
    if (name === '--wait' && value !== undefined && /^[1-9]\d{0,5}$/u.test(value)) {
      if (wait) throw new Error(`${USAGE}\n--wait and --no-wait are one choice`);
      wait = { seconds: Number(value) };
      continue;
    }
    throw new Error(
      `${USAGE}\nrefused: ${[name, value].filter((part) => part !== undefined).join(' ')}; --label and --project use lower-case letters, digits and hyphens, --kind is one of ${RunProgressKindSchema.options.join('|')}, --task is a reference without spaces, --memory-mb is a whole number of MiB, --attempts is 2 to 5, --wait is a whole number of seconds`,
    );
  }
  if (label === undefined) throw new Error(`${USAGE}\n--label names the run`);
  /*
   * A run without a kind reads as a faceless «run» to whoever watches the node, and the question
   * «what is this and who started it» was answered by walking the process tree.
   */
  if (kind === undefined)
    throw new Error(
      `run-kind-missing: --kind says what the run is, one of ${RunProgressKindSchema.options.join('|')}\n${USAGE}`,
    );
  if (attempts !== undefined && (planPath !== undefined || observeOnly))
    throw new Error(`${USAGE}\n--attempts repeats a command that holds a place`);
  if (observeOnly && wait)
    throw new Error(
      `${USAGE}\n--observe-only takes no place, so it neither waits nor refuses`,
    );
  if (observeOnly && memoryMb !== undefined)
    throw new Error(
      `${USAGE}\n--observe-only takes no place, so --memory-mb does not apply`,
    );
  if (planPath !== undefined && separator !== -1)
    throw new Error(`${USAGE}\n--plan and "-- <command>" are mutually exclusive`);
  if (planPath === undefined) {
    if (separator === -1) throw new Error(`${USAGE}\nthe command follows "--"`);
    const [head, ...rest] = commandPart;
    if (head === undefined) throw new Error(`${USAGE}\nno command follows "--"`);
    return {
      label,
      ...(projectId ? { projectId } : {}),
      kind,
      ...(task ? { task } : {}),
      ...(memoryMb !== undefined ? { memoryMb } : {}),
      ...(attempts ? { attempts } : {}),
      ...(observeOnly ? { observeOnly: true } : {}),
      ...(wait ? { wait } : {}),
      argv: [head, ...rest],
    };
  }
  return {
    label,
    ...(projectId ? { projectId } : {}),
    kind,
    ...(task ? { task } : {}),
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(observeOnly ? { observeOnly: true } : {}),
    ...(wait ? { wait } : {}),
    planPath,
  };
}

const COMMAND_NOT_STARTED_PREFIX = 'command not started: ';

function formatNotStartedLine(message: string): string {
  const firstLine =
    message
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? 'admission failed before command start';
  return firstLine.startsWith(COMMAND_NOT_STARTED_PREFIX)
    ? firstLine
    : `${COMMAND_NOT_STARTED_PREFIX}${firstLine}`;
}

/**
 * `devkit-run`: supervise one command or declarative step plan with admission by default
 * or observation only. Its output and exit code are the command's own. Admission refusals and
 * pre-start runner errors write a single `command not started: …` line to stderr and exit 75.
 */
export async function runNodePlaceCli(
  args: readonly string[],
  run: typeof runInNodePlace = runInNodePlace,
  namedRunDirectory?: string,
): Promise<number> {
  let parsed: RunArguments;
  try {
    parsed = parseRunArguments(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return USAGE_EXIT;
  }
  const { label, projectId, kind, task, memoryMb } = parsed;
  const identity = {
    label,
    ...(projectId === undefined ? {} : { projectId }),
    kind,
    ...(task === undefined ? {} : { task }),
    ...(memoryMb === undefined ? {} : { memoryMb }),
  };
  // The command owns stdout. Runner diagnostics go to stderr in either mode.
  const report = (line: string) => console.error(line);
  let commandStarted = false;
  try {
    if (parsed.planPath !== undefined) {
      let plan: Awaited<ReturnType<typeof readRunStepPlan>>;
      try {
        plan = await readRunStepPlan(parsed.planPath);
      } catch (error) {
        console.error(
          `invalid --plan ${parsed.planPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return USAGE_EXIT;
      }
      const outcome = await runStepPlanInNodePlace({
        plan,
        label,
        kind,
        ...(projectId === undefined ? {} : { projectId }),
        ...(memoryMb === undefined ? {} : { memoryMb }),
        ...(parsed.observeOnly ? { observeOnly: true } : {}),
        ...(parsed.wait ? { wait: parsed.wait } : {}),
        runtimeMaxSeconds: RUNTIME_MAX_SECONDS,
        ...(namedRunDirectory === undefined ? {} : { namedRunDirectory }),
        report,
        deps: {
          execute: (...command) => {
            commandStarted = true;
            return runNodeRunCommand(...command);
          },
        },
      });
      if (outcome.status === 'refused') {
        console.error(formatNotStartedLine(outcome.message));
        return REFUSED_EXIT;
      }
      return outcome.exitCode;
    }
    const argv = parsed.argv;
    if (!argv) return USAGE_EXIT;
    if (parsed.observeOnly)
      return await withNamedRun(
        {
          label,
          ...(projectId === undefined ? {} : { projectId }),
          report,
          ...(namedRunDirectory === undefined ? {} : { directory: namedRunDirectory }),
        },
        ({ environment }) => {
          commandStarted = true;
          return runNodeRunCommand(argv, environment);
        },
      );
    /* Measured from the moment the command starts, not while it waits for its place. */
    let outside: OutsideQueueEntry[] | undefined;
    const execute: typeof runNodeRunCommand = async (...command) => {
      const watch = await watchOutsideQueue();
      commandStarted = true;
      try {
        return await runNodeRunCommand(...command);
      } finally {
        outside = await watch?.stop();
      }
    };
    /*
     * A retry inside one place holds it between the attempts: measured, a place held 52 minutes for
     * 30 minutes of build while another project's gate waited 34. Each attempt is its own run, so
     * the place goes back when the command ends and the next attempt stands in the line again.
     */
    const attempts = parsed.attempts ?? 1;
    for (let attempt = 1; ; attempt++) {
      let outcome: Awaited<ReturnType<typeof run>>;
      try {
        outcome = await run({
          ...identity,
          argv,
          runtimeMaxSeconds: RUNTIME_MAX_SECONDS,
          ...(parsed.wait ? { wait: parsed.wait } : {}),
          report,
          deps: { execute },
        });
      } finally {
        reportOutsideQueue(outside, report);
      }
      if (outcome.status === 'refused') {
        console.error(formatNotStartedLine(outcome.message));
        return REFUSED_EXIT;
      }
      if (outcome.exitCode === 0 || attempt >= attempts) return outcome.exitCode;
      report(
        `→ attempt ${attempt} of ${attempts} exited ${outcome.exitCode}; the place is given back and attempt ${attempt + 1} stands in the line again`,
      );
    }
  } catch (error) {
    /* SIGTERM or SIGHUP to this runner stopped the command: the code a shell reports for it, in either mode. */
    if (error instanceof TerminalCommandSignal) return signalExitStatus(error.signal);
    /* Ctrl-C in the line for the place: the command never started, and the waiter is already out of the line. */
    if (error instanceof NodeRunInterruptedError) {
      console.error(
        'interrupted while waiting for the run place; the command was not started',
      );
      return INTERRUPTED_EXIT;
    }
    /*
     * Any admission, lock or runner-setup failure before the command starts exits 75 with one
     * reason line so callers never confuse "command did not start" with a failing command exit 1.
     */
    const isTypedPreStartFailure =
      error instanceof NodeStateLockTimeoutError ||
      error instanceof KernelFileLockTimeoutError ||
      error instanceof RunWorkloadError;
    if (!commandStarted && (isTypedPreStartFailure || run === runInNodePlace)) {
      console.error(
        formatNotStartedLine(error instanceof Error ? error.message : String(error)),
      );
      return REFUSED_EXIT;
    }
    throw error;
  }
}

/**
 * What ran outside the queue while this run did. Said on every outcome: a timeout reads it as the
 * cause, and a pass that ran beside it reads it as a measurement taken on a busy node.
 */
function reportOutsideQueue(
  found: readonly OutsideQueueEntry[] | undefined,
  report: (line: string) => void,
): void {
  if (!found || found.length === 0) return;
  report('→ outside the queue while this ran, heavy work held no run place:');
  for (const line of describeOutsideQueue(found)) report(`  ${line}`);
}

if (import.meta.main) process.exit(await runNodePlaceCli(Bun.argv.slice(2)));
