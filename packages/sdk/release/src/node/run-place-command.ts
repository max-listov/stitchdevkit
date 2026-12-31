import type { CommandEnvironment } from '../../../src/command.ts';
import { isFailedExit } from '../../../src/run-failure.ts';
import type { RunWorkKind } from '../../../src/run-progress-contract.ts';
import type { RunFacts } from '../../../src/run-record.ts';
import type { OutOfTurnWord } from '../../../src/run-times.ts';
import { runTerminalCommand } from '../../../src/terminal-command.ts';
import { operatorLine } from '../engine/command-output.ts';
import { underRunName } from '../process/run-process-names.ts';
import type { RunDescription, RunSteps, RunTasks } from '../run/run-description.ts';
import type { CommandRest } from './command-rest.ts';
import {
  environmentRecord,
  withPlacesNamed,
  withRunCompilerPlaces,
} from './run-compiler-places.ts';
import type { NodeRunWait } from './run-line.ts';
import { runPlaceEnvironment, withNodeRunPlace } from './run-place.ts';

/*
 * One command as one run of the node: the place is taken and given back by `withNodeRunPlace`,
 * and what is started in it here is a command in this terminal.
 */

/** How long a leader has to leave after the operator's SIGTERM before it is killed. */
const LEADER_STOP_GRACE_MS = 5_000;

/** A command in the terminal of this process: its output and its exit code are its own. */
export function runNodeRunCommand(
  argv: readonly [string, ...string[]],
  environment: CommandEnvironment,
  signal?: AbortSignal,
  cwd?: string,
): Promise<number> {
  return runTerminalCommand({
    argv: underRunName(argv, environment),
    environment,
    ...(cwd ? { cwd } : {}),
    ...(signal ? { signal } : {}),
    stop: { target: 'leader', graceMs: LEADER_STOP_GRACE_MS },
  });
}

/**
 * Run one command as one admitted run of this node. The answer is the command's exit code, or the
 * refusal of a node that had no place or no memory for it; a refused command was never started.
 */
export async function runInNodePlace(input: {
  label: string;
  projectId?: string;
  kind?: RunWorkKind;
  /** It takes an ordinary place whatever its earlier runs were measured at. */
  heavy?: boolean;
  /** The task the run is for, as the caller names it, or every one of them. */
  task?: RunTasks;
  facts?: RunFacts;
  /** Optional smaller memory ceiling in MiB (bounded by the node envelope policy). */
  memoryMb?: number;
  /** What one compiler place weighs, declared; measured by the last run of the command otherwise. */
  compilerMemoryMb?: number;
  argv: readonly [string, ...string[]];
  runtimeMaxSeconds?: number;
  wait?: NodeRunWait;
  /** The word that lets this run start out of turn. */
  outOfTurn?: OutOfTurnWord;
  /** Shared resources the run declares with `--needs`. */
  needs?: readonly string[];
  /** Its parts by name, which the queue shows. */
  steps?: RunSteps;
  /** Told before the command starts what the run is for and will do now: it may have been said anew in the line. */
  described?: (description: RunDescription) => void;
  report?: (line: string) => void;
  /** The sleep of the command this process was started for, while it waits (`command-rest.ts`). */
  rest?: CommandRest;
  deps?: Parameters<typeof withNodeRunPlace>[0]['deps'] & {
    execute?: typeof runNodeRunCommand;
  };
}): Promise<
  { status: 'refused'; message: string } | { status: 'ran'; exitCode: number }
> {
  const execute = input.deps?.execute ?? runNodeRunCommand;
  const report = input.report ?? operatorLine;
  /* The command and every process it starts share one directory of compiler places. */
  const withPlaces = (
    environment: CommandEnvironment,
    memoryMb: number | null,
    start: (environment: CommandEnvironment) => Promise<number>,
  ) =>
    withRunCompilerPlaces(
      {
        environment: environmentRecord(environment),
        cwd: process.cwd(),
        argv: input.argv,
        memoryMb,
        declaredMb: input.compilerMemoryMb,
        report,
      },
      (additions) => start(withPlacesNamed(environment, additions)),
    );
  const outcome = await withNodeRunPlace({
    label: input.label,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    ...(input.kind === undefined ? {} : { kind: input.kind }),
    ...(input.heavy ? { heavy: true } : {}),
    ...(input.task === undefined ? {} : { task: input.task }),
    ...(input.facts === undefined ? {} : { facts: input.facts }),
    ...(input.memoryMb === undefined ? {} : { memoryMb: input.memoryMb }),
    ...(input.runtimeMaxSeconds === undefined
      ? {}
      : { runtimeMaxSeconds: input.runtimeMaxSeconds }),
    ...(input.wait ? { wait: input.wait } : {}),
    ...(input.outOfTurn ? { outOfTurn: input.outOfTurn } : {}),
    ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
    ...(input.steps ? { steps: input.steps } : {}),
    report,
    ...(input.rest ? { rest: input.rest } : {}),
    ...(input.deps ? { deps: input.deps } : {}),
    argv: input.argv,
    failed: isFailedExit,
    inside: (held) =>
      withPlaces(
        runPlaceEnvironment(held, {}, input.deps?.ambientEnvironment),
        /* Inside a scope its cgroup limit is the run's memory, read with it. */
        null,
        (environment) => execute(input.argv, environment),
      ),
    unmanaged: ({ environment }) => {
      report('→ this node declares no run envelope: resource limits are not applied');
      return withPlaces(environment, null, (named) => execute(input.argv, named));
    },
    granted: (run) => {
      const [head, ...rest] = [...run.wrapper, ...input.argv];
      if (head === undefined) throw new Error('node-run-empty-command');
      if (run.description) input.described?.(run.description);
      return withPlaces(run.environment, run.memoryMb, (environment) =>
        execute([head, ...rest], environment, run.signal),
      );
    },
  });
  return outcome.status === 'refused'
    ? outcome
    : { status: 'ran', exitCode: outcome.value };
}
