#!/usr/bin/env -S bun --no-env-file
import { signalExitStatus } from '../../../src/command.ts';
import { commandsOf } from '../../../src/doctor-run-queue-shell.ts';
import { isFailedExit } from '../../../src/run-failure.ts';
import type { StepOutputObserver } from '../../../src/step-output.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import { withNamedRun } from '../run/named-run.ts';
import { describeOutsideQueue } from '../run/outside-queue.ts';
import { isBuildCommand } from '../run/outside-queue-builds.ts';
import {
  type OutsideQueueObservation,
  type OutsideQueueWatch,
  watchOutsideQueue,
} from '../run/outside-queue-watch.ts';
import { RunWorkloadError } from '../run/workload/errors.ts';
import { KernelFileLockTimeoutError } from '../system/kernel-file-lock.ts';
import { runShardedBunTest, runShardedBunTestInNodePlace } from './bun-test-shards.ts';
import { countingCommand, uncountedProgress } from './counted-progress.ts';
import { heldNodeRun } from './held-run.ts';
import { runHistoryCli } from './run-history-cli.ts';
import { NodeRunInterruptedError } from './run-place.ts';
import {
  parseRunArguments,
  RUN_USAGE,
  type RunArguments,
  shardOptionsOf,
} from './run-place-args.ts';
import { runInNodePlace, runNodeRunCommand } from './run-place-command.ts';
import { readRunStepPlan, runStepPlanInNodePlace } from './run-step-plan.ts';
import {
  COMMAND_NOT_STARTED_PREFIX,
  RUN_REFUSED_EXIT,
  RUN_RUNTIME_MAX_SECONDS,
} from './script-run.ts';
import { NodeStateLockTimeoutError } from './state-lock.ts';

/** A command line that names no run: the caller's error, told apart from the command's own code. */
const USAGE_EXIT = 64;
/** The run was interrupted from the terminal while it waited for its place: what a shell reports for SIGINT. */
const INTERRUPTED_EXIT = 130;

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

export interface RunNodePlaceCliOptions {
  readonly run?: typeof runInNodePlace;
  readonly namedRunDirectory?: string;
  readonly onStepOutput?: StepOutputObserver;
}

/**
 * `devkit run`: supervise one command, sharded `bun test` run, or declarative step plan with
 * admission by default or observation only. Its output and exit code are the command's own.
 * Admission refusals and pre-start runner errors write a single `command not started: …` line
 * to stderr and exit 75.
 */
export async function runNodePlaceCli(
  args: readonly string[],
  options: RunNodePlaceCliOptions = {},
): Promise<number> {
  const { run = runInNodePlace, namedRunDirectory, onStepOutput } = options;
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(RUN_USAGE);
    return 0;
  }
  if (args[0] === 'history')
    return await runHistoryCli(args.slice(1), {
      write: (line) => console.log(line),
      writeError: (line) => console.error(line),
      ...(onStepOutput ? { onStepOutput } : {}),
    });
  let parsed: RunArguments;
  try {
    parsed = parseRunArguments(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return USAGE_EXIT;
  }
  const { label, projectId, kind, task, memoryMb } = parsed;
  // The command owns stdout. Runner diagnostics go to stderr in either mode.
  const report = (line: string) => console.error(line);
  let commandStarted = false;
  try {
    if (kind === 'wait')
      return await runWait(parsed, {
        report,
        namedRunDirectory,
        onStart: () => {
          commandStarted = true;
        },
      });
    const identity = {
      label,
      ...(projectId === undefined ? {} : { projectId }),
      kind,
      ...(task === undefined ? {} : { task }),
      ...(memoryMb === undefined ? {} : { memoryMb }),
    };
    const runCommand = parsed.progress
      ? countingCommand(parsed.progress, { label, kind, report })
      : runNodeRunCommand;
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
      let watchPromise: Promise<OutsideQueueWatch | null> | undefined;
      let outside: OutsideQueueObservation | undefined;
      try {
        const outcome = await runStepPlanInNodePlace({
          plan,
          label,
          kind,
          ...(projectId === undefined ? {} : { projectId }),
          ...(task === undefined ? {} : { task }),
          ...(memoryMb === undefined ? {} : { memoryMb }),
          ...(parsed.observeOnly ? { observeOnly: true } : {}),
          ...(parsed.wait ? { wait: parsed.wait } : {}),
          ...(parsed.outOfTurn ? { outOfTurn: parsed.outOfTurn } : {}),
          ...(parsed.needs ? { needs: parsed.needs } : {}),
          runtimeMaxSeconds: RUN_RUNTIME_MAX_SECONDS,
          ...(namedRunDirectory === undefined ? {} : { namedRunDirectory }),
          onStart: () => {
            commandStarted = true;
            if (!parsed.observeOnly && watchPromise === undefined) {
              watchPromise = watchOutsideQueue();
            }
          },
          report,
        });
        if (outcome.status === 'refused') {
          console.error(formatNotStartedLine(outcome.message));
          return RUN_REFUSED_EXIT;
        }
        return outcome.exitCode;
      } finally {
        if (watchPromise !== undefined) {
          const watch = await watchPromise;
          outside = await watch?.stop();
        }
        reportOutsideQueue(outside, report);
      }
    }
    const argv = parsed.argv;
    if (!argv) return USAGE_EXIT;
    if (parsed.observeOnly)
      return await withNamedRun(
        {
          label,
          ...(projectId === undefined ? {} : { projectId }),
          report,
          kind,
          ...(task === undefined ? {} : { task }),
          failed: isFailedExit,
          ...(namedRunDirectory === undefined ? {} : { directory: namedRunDirectory }),
        },
        ({ environment }) => {
          if (parsed.shards !== undefined) {
            return runShardedBunTest({
              argv,
              shards: parsed.shards,
              ...shardOptionsOf(parsed),
              environment,
              held: heldNodeRun(),
              onStart: () => {
                commandStarted = true;
              },
              report,
            });
          }
          commandStarted = true;
          return runCommand(argv, environment);
        },
      );
    if (parsed.shards !== undefined) {
      let watch: OutsideQueueWatch | null = null;
      try {
        const outcome = await runShardedBunTestInNodePlace({
          ...identity,
          shards: parsed.shards,
          ...shardOptionsOf(parsed),
          argv,
          runtimeMaxSeconds: RUN_RUNTIME_MAX_SECONDS,
          ...(parsed.wait ? { wait: parsed.wait } : {}),
          ...(parsed.outOfTurn ? { outOfTurn: parsed.outOfTurn } : {}),
          ...(parsed.needs ? { needs: parsed.needs } : {}),
          onStart: () => {
            commandStarted = true;
          },
          report,
          wrapExecution: async (action) => {
            watch = heldNodeRun() === null ? await watchOutsideQueue() : null;
            return await action();
          },
        });
        if (outcome.status === 'refused') {
          console.error(formatNotStartedLine(outcome.message));
          return RUN_REFUSED_EXIT;
        }
        return outcome.exitCode;
      } finally {
        reportOutsideQueue(await stopWatch(watch), report);
      }
    }
    /*
     * Measured from the moment the command starts, not while it waits for its place, and ended after
     * the place went back: the last measurement takes seconds that are neither the command's time nor
     * a reason for the next run to wait.
     */
    let watch: OutsideQueueWatch | null = null;
    const execute: typeof runNodeRunCommand = async (...command) => {
      watch = await watchOutsideQueue();
      commandStarted = true;
      return await runCommand(...command);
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
          ...(parsed.compilerMemoryMb === undefined
            ? {}
            : { compilerMemoryMb: parsed.compilerMemoryMb }),
          argv,
          runtimeMaxSeconds: RUN_RUNTIME_MAX_SECONDS,
          ...(parsed.wait ? { wait: parsed.wait } : {}),
          ...(parsed.outOfTurn ? { outOfTurn: parsed.outOfTurn } : {}),
          ...(parsed.needs ? { needs: parsed.needs } : {}),
          report,
          deps: { execute },
        });
      } finally {
        reportOutsideQueue(await stopWatch(watch), report);
        watch = null;
      }
      if (outcome.status === 'refused') {
        console.error(formatNotStartedLine(outcome.message));
        return RUN_REFUSED_EXIT;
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
      return RUN_REFUSED_EXIT;
    }
    throw error;
  }
}

/** Wait for what happens elsewhere: a named run with a deadline, which takes no place. */
async function runWait(
  wait: RunArguments,
  run: {
    report: (line: string) => void;
    namedRunDirectory: string | undefined;
    onStart: () => void;
  },
): Promise<number> {
  const { label, projectId, kind, task, argv, deadlineSeconds } = wait;
  if (!argv || deadlineSeconds === undefined) return USAGE_EXIT;
  const work = commandsOf(argv).find((one) => isBuildCommand(one.join(' ')));
  if (work !== undefined) {
    console.error(
      `wait-is-work: "${work.join(' ')}" builds or tests, so it takes a place: name its kind (build, test, verify) instead of wait`,
    );
    return USAGE_EXIT;
  }
  const { report } = run;
  const command = countingCommand(wait.progress ?? uncountedProgress(label), {
    label,
    kind,
    report,
    deadlineSeconds,
  });
  return await withNamedRun(
    {
      label,
      ...(projectId === undefined ? {} : { projectId }),
      report,
      kind,
      ...(task === undefined ? {} : { task }),
      ...(run.namedRunDirectory === undefined
        ? {}
        : { directory: run.namedRunDirectory }),
    },
    ({ environment }) => {
      const until = new Date(Date.now() + deadlineSeconds * 1_000);
      report(
        `→ waiting for "${label}" until ${until.toISOString()}; it takes no run place`,
      );
      run.onStart();
      return command(argv, environment);
    },
  );
}

/** Takes the watch as an argument: a closure assigns it, and its reader sees only the declaration. */
async function stopWatch(
  watch: OutsideQueueWatch | null,
): Promise<OutsideQueueObservation | undefined> {
  return watch === null ? undefined : await watch.stop();
}

/**
 * What ran outside the queue while this run did. Said on every outcome: a timeout reads it as the
 * cause, and a pass that ran beside it reads it as a measurement taken on a busy node.
 */
function reportOutsideQueue(
  outside: OutsideQueueObservation | undefined,
  report: (line: string) => void,
): void {
  if (!outside) return;
  const { found, unmeasured } = outside;
  if (unmeasured !== null)
    report(`→ heavy work outside the queue was not measured: ${unmeasured}`);
  if (found.length === 0) return;
  report('→ outside the queue while this ran, heavy work held no run place:');
  for (const line of describeOutsideQueue(found)) report(`  ${line}`);
}

if (import.meta.main) process.exit(await runNodePlaceCli(Bun.argv.slice(2)));
