#!/usr/bin/env bun
import { signalExitStatus } from '../../../src/command.ts';
import {
  type RunProgressKind,
  RunProgressKindSchema,
} from '../../../src/run-progress-contract.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import { withNamedRun } from '../run/named-run.ts';
import { NodeNamedRunSchema } from '../run/named-run-contract.ts';
import type { NodeRunWait } from './run-line.ts';
import { NodeRunInterruptedError } from './run-place.ts';
import { runInNodePlace, runNodeRunCommand } from './run-place-command.ts';
import { readRunStepPlan, runStepPlanInNodePlace } from './run-step-plan.ts';

const USAGE =
  'Usage: devkit-run --label <name> [--kind <quality|gate|verify|release|build|test|acceptance>] [--project <id>] [--wait <seconds> | --no-wait | --observe-only] (--plan <file.json|-> | -- <command> [arguments…])\nNote: omit --project inside a repository with .passport.json — DevKit reads identity.project automatically.';

/** A command line that names no run: the caller's error, told apart from the command's own code. */
const USAGE_EXIT = 64;
/**
 * The node had no place or no memory for the run, and the command was never started. The code is
 * the conventional "try again later", so a script tells a refused run from a failed one.
 */
const REFUSED_EXIT = 75;
/** The run was interrupted from the terminal while it waited for its place: what a shell reports for SIGINT. */
const INTERRUPTED_EXIT = 130;
/** Long enough for any suite, short enough that a forgotten scope does not outlive the day. */
const RUNTIME_MAX_SECONDS = 7_200;

interface RunArguments {
  label: string;
  projectId?: string;
  kind?: RunProgressKind;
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
      `${USAGE}\nrefused: ${[name, value].filter((part) => part !== undefined).join(' ')}; --label and --project use lower-case letters, digits and hyphens, --kind is one of ${RunProgressKindSchema.options.join('|')}, --wait is a whole number of seconds`,
    );
  }
  if (label === undefined) throw new Error(`${USAGE}\n--label names the run`);
  if (observeOnly && wait)
    throw new Error(
      `${USAGE}\n--observe-only takes no place, so it neither waits nor refuses`,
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
      ...(kind ? { kind } : {}),
      ...(observeOnly ? { observeOnly: true } : {}),
      ...(wait ? { wait } : {}),
      argv: [head, ...rest],
    };
  }
  return {
    label,
    ...(projectId ? { projectId } : {}),
    ...(kind ? { kind } : {}),
    ...(observeOnly ? { observeOnly: true } : {}),
    ...(wait ? { wait } : {}),
    planPath,
  };
}

/**
 * `devkit-run`: supervise one command or declarative step plan with admission by default
 * or observation only. Its output and exit code are the command's own. Admission refusals go to
 * stderr and exit 75.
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
  const { label, projectId, kind } = parsed;
  const identity = {
    label,
    ...(projectId === undefined ? {} : { projectId }),
    ...(kind === undefined ? {} : { kind }),
  };
  // The command owns stdout. Runner diagnostics go to stderr in either mode.
  const report = (line: string) => console.error(line);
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
        kind: kind ?? 'gate',
        ...(projectId === undefined ? {} : { projectId }),
        ...(parsed.observeOnly ? { observeOnly: true } : {}),
        ...(parsed.wait ? { wait: parsed.wait } : {}),
        runtimeMaxSeconds: RUNTIME_MAX_SECONDS,
        ...(namedRunDirectory === undefined ? {} : { namedRunDirectory }),
        report,
      });
      if (outcome.status === 'refused') {
        console.error(outcome.message);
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
        ({ environment }) => runNodeRunCommand(argv, environment),
      );
    const outcome = await run({
      ...identity,
      argv,
      runtimeMaxSeconds: RUNTIME_MAX_SECONDS,
      ...(parsed.wait ? { wait: parsed.wait } : {}),
      report,
    });
    if (outcome.status === 'refused') {
      console.error(outcome.message);
      return REFUSED_EXIT;
    }
    return outcome.exitCode;
  } catch (error) {
    /* SIGTERM or SIGHUP to this runner stopped the command: the code a shell reports for it, in either mode. */
    if (error instanceof TerminalCommandSignal) return signalExitStatus(error.signal);
    /* Ctrl-C in the line for the place: the command never started, and the waiter is already out of the line. */
    if (!(error instanceof NodeRunInterruptedError)) throw error;
    console.error(
      'interrupted while waiting for the run place; the command was not started',
    );
    return INTERRUPTED_EXIT;
  }
}

if (import.meta.main) process.exit(await runNodePlaceCli(Bun.argv.slice(2)));
