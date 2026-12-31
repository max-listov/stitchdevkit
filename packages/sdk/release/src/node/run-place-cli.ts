#!/usr/bin/env -S bun --no-env-file
import { statSync } from 'node:fs';
import path from 'node:path';
import { signalExitStatus } from '../../../src/command.ts';
import { commandsOf } from '../../../src/doctor-run-queue-shell.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import { isFailedExit } from '../../../src/run-failure.ts';
import type { RunFacts } from '../../../src/run-record.ts';
import type { StepOutputObserver } from '../../../src/step-output.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import { passportProjectOf } from '../product/passport-project.ts';
import { guardHookRefusal } from '../run/command-guard.ts';
import { withNamedRun } from '../run/named-run.ts';
import { describeOutsideQueue } from '../run/outside-queue.ts';
import { isBuildCommand } from '../run/outside-queue-builds.ts';
import {
  type OutsideQueueObservation,
  type OutsideQueueWatch,
  watchOutsideQueue,
} from '../run/outside-queue-watch.ts';
import type { RunDescription, RunSteps, RunTasks } from '../run/run-description.ts';
import { nodeRunProgressRoot } from '../run/run-history.ts';
import { RunWorkloadError } from '../run/workload/errors.ts';
import { KernelFileLockTimeoutError } from '../system/kernel-file-lock.ts';
import { runShardedBunTest, runShardedBunTestInNodePlace } from './bun-test-shards.ts';
import type { CommandRest } from './command-rest.ts';
import { countedByName, countingCommand, uncountedProgress } from './counted-progress.ts';
import { heldNodeRun } from './held-run.ts';
import { knownFailure } from './known-failure.ts';
import { runHistoryCli } from './run-history-cli.ts';
import { NodeRunInterruptedError } from './run-place.ts';
import { parseRunArguments, RUN_USAGE, type RunArguments } from './run-place-args.ts';
import { runInNodePlace, runNodeRunCommand } from './run-place-command.ts';
import { shardOptionsOf } from './run-shard-args.ts';
import { readRunStepPlan, runStepPlanInNodePlace } from './run-step-plan.ts';
import {
  COMMAND_NOT_STARTED_PREFIX,
  RUN_REFUSED_EXIT,
  RUN_RUNTIME_MAX_SECONDS,
} from './script-run.ts';
import { NodeStateLockTimeoutError } from './state-lock.ts';

/** What the hook of a shell command ends with when the command must not start. */
const HOOK_REFUSED_EXIT = 2;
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

/** What a run was, for those who are told when it has ended. */
interface RanRun {
  label?: string;
  projectId?: string | undefined;
}

export interface RunNodePlaceCliOptions {
  readonly run?: typeof runInNodePlace;
  readonly namedRunDirectory?: string;
  readonly onStepOutput?: StepOutputObserver;
  /** Named by the process of the command itself: while it waits it may sleep (`command-rest.ts`). */
  readonly rest?: CommandRest;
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
  const ran: RanRun = {};
  try {
    return await runPlaceCommand(args, options, ran);
  } finally {
    /* Out of the line already, unless something failed before the run took up its wait again. */
    await options.rest?.resumed?.entry.leave();
    if (ran.label !== undefined)
      await tellWaitingTasks(ran.label, ran.projectId, options.namedRunDirectory);
  }
}

/** Where the runs are kept: of this node, or beside the named runs a caller keeps elsewhere. */
const progressRootOf = async (namedRuns: string | undefined): Promise<string> =>
  namedRuns === undefined
    ? await nodeRunProgressRoot()
    : path.join(path.dirname(namedRuns), 'run-progress');

/** Write what the run said into the tasks that wait for it. It never changes the outcome of the run. */
async function tellWaitingTasks(
  label: string,
  project: string | undefined,
  namedRuns: string | undefined,
) {
  const report = (line: string) => console.error(`→ ${line}`);
  try {
    // load-on-demand: the reader of tasks is needed when the run has ended, not to start it.
    const { tellTaskChecks } = await loadOnDemand(
      () => import('../../../quality/src/task-check-result.ts'),
    );
    const said = await tellTaskChecks({
      cwd: process.cwd(),
      progressRoot: await progressRootOf(namedRuns),
      environment: Bun.env,
      label,
      ...(project === undefined ? {} : { project }),
    });
    for (const line of said) report(line);
  } catch (error) {
    report(
      `the tasks that wait for "${label}" were not written: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** What is known of the run, with the deliveries it names; one that is not open does not stop the run. */
async function factsWithDeliveries(
  { facts, deliveries, projectId }: RunArguments,
  report: (line: string) => void,
): Promise<RunFacts | undefined> {
  if (deliveries === undefined) return facts;
  try {
    // load-on-demand: most runs name no delivery.
    const { namedDeliveries } = await loadOnDemand(
      () => import('../run/delivery-store.ts'),
    );
    const { ids, notOpen } = await namedDeliveries(
      projectId ?? (await passportProjectOf(process.cwd())),
      deliveries,
    );
    for (const name of notOpen)
      report(`→ no delivery of ${name} is open; the run is recorded without it`);
    return ids.length === 0 ? facts : { ...facts, deliveries: ids };
  } catch (error) {
    report(
      `→ the deliveries of this node were not read, and the run is recorded without one: ${error instanceof Error ? error.message : String(error)}`,
    );
    return facts;
  }
}

async function runPlaceCommand(
  args: readonly string[],
  options: RunNodePlaceCliOptions,
  ran: RanRun,
): Promise<number> {
  const { run = runInNodePlace, namedRunDirectory, onStepOutput, rest } = options;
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
  if (args.length === 1 && args[0] === 'guard') {
    const refusal = await guardHookRefusal(await Bun.stdin.text(), process.cwd());
    if (refusal !== null) console.error(refusal);
    return refusal === null ? 0 : HOOK_REFUSED_EXIT;
  }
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
  /* Asked before the line, and not again by a run that slept in it. */
  if (parsed.unlessFailed !== undefined && !rest?.resumed) {
    const failure = await knownFailure({
      checks: parsed.unlessFailed,
      project: projectId,
      cwd: process.cwd(),
      progressRoot: await progressRootOf(namedRunDirectory),
    });
    if (failure !== null) {
      console.error(formatNotStartedLine(failure));
      return RUN_REFUSED_EXIT;
    }
  }
  let commandStarted = false;
  if (kind !== 'wait') Object.assign(ran, { label, projectId });
  const facts = await factsWithDeliveries(parsed, report);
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
      ...(facts === undefined ? {} : { facts }),
      ...(memoryMb === undefined ? {} : { memoryMb }),
      ...(parsed.heavy ? { heavy: true } : {}),
    };
    /* What the run is for may be said anew while it waits, and the next attempt goes on with it. */
    let said: RunDescription | null = null;
    const runCommand: typeof runNodeRunCommand = (...command) => {
      const { progress } = parsed;
      if (!progress) return runNodeRunCommand(...command);
      const counted =
        progress.named && progress.match && said
          ? countedByName(progress.match, said.steps.names, progress.failed)
          : progress;
      return countingCommand(counted, { label, kind, report })(...command);
    };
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
          ...(facts === undefined ? {} : { facts }),
          ...(memoryMb === undefined ? {} : { memoryMb }),
          ...(parsed.heavy ? { heavy: true } : {}),
          ...(parsed.observeOnly ? { observeOnly: true } : {}),
          ...(parsed.wait ? { wait: parsed.wait } : {}),
          ...(parsed.outOfTurn ? { outOfTurn: parsed.outOfTurn } : {}),
          ...(parsed.needs ? { needs: parsed.needs } : {}),
          /* A plan that came through standard input or a pipe cannot be read again. */
          ...(rest && parsed.planPath !== '-' && statSync(parsed.planPath).isFile()
            ? { rest }
            : {}),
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
          ...(facts === undefined ? {} : { facts }),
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
          ...(rest ? { rest } : {}),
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
          ...describedBy(parsed, said),
          ...(rest && attempt === 1 ? { rest } : {}),
          described: (description) => {
            said = description;
          },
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

/** What a run says of itself: by its arguments, or by what was said of it in the line before. */
function describedBy(
  { task, steps, progress }: RunArguments,
  said: RunDescription | null,
): { task?: RunTasks; steps: RunSteps } {
  if (said !== null) return { task: said.tasks, steps: said.steps };
  return {
    ...(task === undefined ? {} : { task }),
    steps: {
      names: progress?.named ? progress.steps.map(({ name }) => name) : (steps ?? []),
      fixed: progress !== undefined && !progress.named,
    },
  };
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
