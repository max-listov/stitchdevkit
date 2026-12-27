import {
  type CommandEnvironment,
  type CommandSpec,
  runFiniteCommand,
  signalExitStatus,
} from '../../../src/command.ts';
import { isFailedExit } from '../../../src/run-failure.ts';
import { openRunProgress } from '../../../src/run-progress.ts';
import type { RunProgressKind } from '../../../src/run-progress-contract.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import { environmentRecord, withPlacesNamed } from './run-compiler-places.ts';
import type { runNodeRunCommand } from './run-place-command.ts';

/*
 * A render, an upload or a copy is one process that says how far it is in lines of its own. Such a run
 * has no steps to declare a plan of, and its readers saw a clock. Its lines are counted here, and a part
 * of what it has to do is a step.
 */

/** How a run says how far it is: what counts, and the steps the count is told in. */
export interface CountedProgress {
  /** `null` when the command is one step and its lines say nothing.
   * A line that says how much is done (the number of its first group) or, without a group, one more. */
  readonly match: RegExp | null;
  /** How much there is to do. */
  readonly total: number;
  readonly steps: readonly { readonly name: string; readonly upTo: number }[];
}

/** More steps than a reader takes in at once are no more precise: a step is then several units. */
const MOST_STEPS = 20;
const MOST_UNITS = 10_000_000;
/** What is kept of a line that does not end. */
const LINE_CHARACTERS = 65_536;
/** How long the output may stay open after the program ended: something it started still holds it. */
const DRAIN_MS = 5_000;
/** How long the program has to leave after the operator's SIGTERM before it is killed. */
const STOP_GRACE_MS = 5_000;

export const PROGRESS_FLAGS: ReadonlySet<string> = new Set([
  '--progress-match',
  '--progress-total',
  '--progress-name',
  '--progress-steps',
]);

function stepsOf(total: number, name: string): CountedProgress['steps'] {
  const count = Math.min(total, MOST_STEPS);
  return Array.from({ length: count }, (_, index) => {
    const from = Math.floor((index * total) / count) + 1;
    const upTo = Math.floor(((index + 1) * total) / count);
    return { name: `${name} ${from === upTo ? upTo : `${from}–${upTo}`}`, upTo };
  });
}

/** The count a command line declares; `null` when it declares none. A half of one is thrown. */
export function parseCountedProgress(
  flags: ReadonlyMap<string, string>,
): CountedProgress | null {
  if (flags.size === 0) return null;
  const pattern = flags.get('--progress-match');
  const total = flags.get('--progress-total');
  const named = flags.get('--progress-steps');
  const name = flags.get('--progress-name');
  if (pattern === undefined)
    throw new Error('--progress-match says which line of the program counts');
  if ((total === undefined) === (named === undefined))
    throw new Error(
      'how much there is to do is one of --progress-total <number> and --progress-steps <name,name,…>',
    );
  if (named !== undefined && name !== undefined)
    throw new Error('--progress-name names the units of --progress-total');
  let match: RegExp;
  try {
    match = new RegExp(pattern, 'u');
  } catch (error) {
    throw new Error(
      `--progress-match is no regular expression: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (named !== undefined) {
    const names = named.split(',').map((one) => one.trim());
    if (
      names.some((one) => one === '' || one.length > 200) ||
      new Set(names).size !== names.length
    )
      throw new Error('--progress-steps are different names of 1 to 200 characters');
    const steps = names.map((one, index) => ({ name: one, upTo: index + 1 }));
    return { match, total: names.length, steps };
  }
  const units = Number(total);
  if (!Number.isInteger(units) || units < 1 || units > MOST_UNITS)
    throw new Error(`--progress-total is a whole number from 1 to ${MOST_UNITS}`);
  if (name !== undefined && (name.trim() === '' || name.length > 100))
    throw new Error('--progress-name is a name of 1 to 100 characters');
  return { match, total: units, steps: stepsOf(units, name?.trim() ?? 'step') };
}

/** Counts the lines of one channel or of both; a bar redrawn with a carriage return is a line each time. */
export function createLineCounter(
  match: RegExp,
  counted: (done: number) => void,
): {
  write: (bytes: Uint8Array, channel: 'stdout' | 'stderr') => void;
  /** The program ended: a last line without its end is a line. */
  end: () => void;
} {
  const channels = {
    stdout: { decoder: new TextDecoder(), rest: '' },
    stderr: { decoder: new TextDecoder(), rest: '' },
  };
  let done = 0;
  const read = (line: string): void => {
    const found = match.exec(Bun.stripANSI(line));
    if (found === null) return;
    const said = found[1] === undefined ? done + 1 : Number(found[1]);
    if (!Number.isFinite(said) || said <= done) return;
    done = said;
    counted(done);
  };
  return {
    write: (bytes, name) => {
      const channel = channels[name];
      const text = channel.rest + channel.decoder.decode(bytes, { stream: true });
      const lines = text.split(/[\r\n]+/u);
      channel.rest = (lines.pop() ?? '').slice(-LINE_CHARACTERS);
      for (const line of lines) read(line);
    },
    end: () => {
      for (const channel of Object.values(channels)) read(channel.rest);
    },
  };
}

function forward(bytes: Uint8Array, channel: 'stdout' | 'stderr'): void | Promise<void> {
  const target = process[channel];
  if (target.write(bytes)) return;
  return new Promise((resolve) => void target.once('drain', resolve));
}

/** What ends the program early: its operator, from the terminal or by a signal to this process. */
const ENDING_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * A command whose output is read here and passed on. It is in a process group of its own, so a Ctrl-C at
 * the terminal reaches this process, and the whole group is stopped with it.
 */
async function runReadCommand(command: {
  argv: CommandSpec['argv'];
  environment: CommandEnvironment;
  cwd?: string;
  signal?: AbortSignal;
  read: (bytes: Uint8Array, channel: 'stdout' | 'stderr') => void;
}): Promise<number> {
  const ending = new AbortController();
  const end = (signal: NodeJS.Signals) => ending.abort(new TerminalCommandSignal(signal));
  for (const signal of ENDING_SIGNALS) process.on(signal, end);
  const ended: { exitCode: number | null; signal: string | null }[] = [];
  const signal =
    command.signal === undefined
      ? ending.signal
      : AbortSignal.any([command.signal, ending.signal]);
  try {
    const outcome = await runFiniteCommand({
      argv: command.argv,
      ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
      environment: command.environment,
      descendants: {
        leave:
          'what a program leaves running is the business of its run: the scope stops it',
      },
      output: {
        stream: (bytes, channel) => {
          command.read(bytes, channel);
          return forward(bytes, channel);
        },
      },
      drainTimeoutMs: DRAIN_MS,
      onLeaderSettled: (event) => {
        if (event.kind === 'exit') ended.push(event);
      },
      signal,
      stop: { target: 'group', graceMs: STOP_GRACE_MS },
    });
    return outcome.exitCode ?? signalExitStatus(outcome.signal);
  } catch (error) {
    /* The program ended by itself; what it left behind kept its output open and is not its failure. */
    const [own] = ended;
    if (own && !signal.aborted) return own.exitCode ?? signalExitStatus(own.signal);
    throw error;
  } finally {
    for (const one of ENDING_SIGNALS) process.off(one, end);
  }
}

/** What `timeout` of a shell exits with: a wait that did not end in time. */
const WAIT_EXPIRED_EXIT = 124;
/** The clock is asked again at least this often: a timer stands still while a laptop sleeps. */
const DEADLINE_LOOK_MS = 30_000;

/** One step for a command whose lines count nothing: it is done when the command is. */
export function uncountedProgress(name: string): CountedProgress {
  return { match: null, total: 1, steps: [{ name, upTo: 1 }] };
}

function startDeadline(seconds: number): {
  at: Date;
  signal: AbortSignal;
  clear: () => void;
} {
  const at = new Date(Date.now() + seconds * 1_000);
  const passed = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const look = (): void => {
    const leftMs = at.getTime() - Date.now();
    if (leftMs <= 0) passed.abort(new Error('wait-expired'));
    else timer = setTimeout(look, Math.min(leftMs, DEADLINE_LOOK_MS));
  };
  look();
  return { at, signal: passed.signal, clear: () => clearTimeout(timer) };
}

/**
 * Run one command and tell its progress by its own lines. The program writes to a pipe and not to the
 * terminal; every byte is passed on. A program that ends well before it did what it was to do has
 * failed: its run is red and so is the exit code. One that is still running at its deadline is stopped
 * with all it started, and its run has expired: that is neither a failure nor the exit code of one.
 */
export function countingCommand(
  progress: CountedProgress,
  run: {
    label: string;
    kind: RunProgressKind;
    report: (line: string) => void;
    /** How long a wait waits. */
    deadlineSeconds?: number;
  },
): typeof runNodeRunCommand {
  return async (argv, environment, signal, cwd) => {
    const { steps, total, match } = progress;
    const deadline =
      run.deadlineSeconds === undefined ? null : startDeadline(run.deadlineSeconds);
    const session = await openRunProgress({
      kind: run.kind,
      label: run.label,
      steps: steps.map(({ name }, index) => ({ name, wave: index + 1 })),
      environment: environmentRecord(environment),
      report: run.report,
      ...(deadline === null ? {} : { deadlineAt: deadline.at }),
    });
    let done = 0;
    let at = 0;
    let telling: Promise<void> = Promise.resolve();
    const tell = async (): Promise<void> => {
      for (
        let step = steps[at];
        step !== undefined && step.upTo <= done;
        step = steps[at]
      ) {
        await session.finishStep(step.name, 'passed');
        at += 1;
        const next = steps[at];
        if (next !== undefined) await session.startStep(next.name);
      }
    };
    const reached = (now: number) => {
      done = now;
      telling = telling.then(tell);
    };
    const count = match === null ? null : createLineCounter(match, reached);
    const named: CommandEnvironment = withPlacesNamed(
      environment,
      session.childEnvironment(),
    );
    const fail = async (): Promise<void> => {
      await telling;
      const cut = steps[at]?.name ?? null;
      if (cut !== null) await session.finishStep(cut, 'failed');
      await session.finish('failed', cut);
    };
    const expire = async (): Promise<number> => {
      await telling;
      await session.finish('expired');
      const counted = match === null ? '' : ` with ${done} of ${total} done`;
      run.report(
        `→ wait-expired: "${run.label}" did not happen in ${run.deadlineSeconds} s${counted}; the command was stopped`,
      );
      return WAIT_EXPIRED_EXIT;
    };
    const [first] = steps;
    if (first !== undefined) await session.startStep(first.name);
    const stops = [signal, deadline?.signal].filter((one) => one !== undefined);
    let exitCode: number;
    try {
      exitCode = await runReadCommand({
        argv,
        environment: named,
        ...(cwd ? { cwd } : {}),
        ...(stops.length === 0 ? {} : { signal: AbortSignal.any(stops) }),
        read: (bytes, channel) => count?.write(bytes, channel),
      });
    } catch (error) {
      if (deadline?.signal.aborted && !signal?.aborted) return await expire();
      /* Stopped from outside: the run that holds the place keeps it as aborted, at the step it was in. */
      if (!(error instanceof TerminalCommandSignal) && !signal?.aborted) await fail();
      throw error;
    } finally {
      deadline?.clear();
    }
    /* A command that answers the stop with an exit code of its own was still stopped by the deadline. */
    if (deadline?.signal.aborted && !signal?.aborted) return await expire();
    if (exitCode !== 0) {
      if (isFailedExit(exitCode) && !signal?.aborted) await fail();
      return exitCode;
    }
    if (count === null) reached(total);
    else count.end();
    await telling;
    if (done >= total) {
      await session.finish('passed');
      return 0;
    }
    await fail();
    run.report(
      `→ run-progress-incomplete: the command exited 0 with ${done} of ${total} done; the run has failed`,
    );
    return 1;
  };
}
