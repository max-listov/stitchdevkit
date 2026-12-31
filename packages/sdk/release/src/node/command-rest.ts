import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { RUN_REST_ENVIRONMENT } from '../../../src/node-run-environment.ts';
import { begunStep } from '../cli/step-continued.ts';
import { errorRecordText } from '../engine/error-record.ts';
import { type RunLineEntry, resumeRunQueue } from '../run/admission-queue.ts';
import type { HeldLease } from '../run/queue-lease.ts';
import { runRestFile } from '../run/run-rest.ts';
import {
  loadLibc,
  type Program,
  type Rest,
  sleepInLine,
} from '../run/run-rest-program.ts';
import { type ResumedRest, ResumedRestSchema } from '../run/run-rest-state.ts';
import { repeatFile } from '../run/run-supersede.ts';
import { MOST_WAITS } from '../run/run-waits.ts';
import { flushNodeProcessStreams } from './commands/flush-streams.ts';
import { COMMAND_NOT_STARTED_PREFIX, RUN_REFUSED_EXIT } from './script-run.ts';

/** What a bare Bun obeys and the program of DevKit does not: kept from the sleeper, and given back. */
const BUN_VARIABLES = /^BUN_(?:OPTIONS|INSPECT.*)$/u;

/** The wait of a run that slept, taken up where it was. */
export interface ResumedWait {
  readonly entry: RunLineEntry;
  readonly state: ResumedRest;
}

/** What a waiting run says of its wait before it sleeps. */
export type RestingWait = Pick<
  ResumedRest,
  'waitId' | 'seconds' | 'extensionMs' | 'waitedMs' | 'saidMs' | 'scope'
> & { readonly waits: Readonly<ResumedRest['waits']> };

/**
 * Whether this process may become the small program that waits (`run-rest-program.ts`), and what it knew when it
 * was that. Only the process of a `devkit run` has one: a script that takes a place through the library has a
 * program of its own, which nobody could start again in the middle.
 */
export interface CommandRest {
  /** When the run was asked for, whatever program it was since. */
  readonly queuedAt: Date;
  readonly resumed: ResumedWait | null;
  /** Sleep until the turn is near. Returns when the process stays what it is. */
  readonly sleep: (
    wait: RestingWait,
    lease: HeldLease,
    report: (line: string) => void,
    stopped: AbortSignal | undefined,
  ) => Promise<void>;
}

/**
 * Let the signals that stop a run end the process at once, and return what gives them back. A signal somebody
 * listens to is kept until the program has time for it, and one kept while it becomes another is never heard.
 */
function endBySignals(): () => void {
  const heard = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).flatMap((signal) =>
    process.listeners(signal).map((listener) => {
      process.off(signal, listener);
      return () => process.on(signal, listener);
    }),
  );
  return () => {
    for (const giveBack of heard) giveBack();
  };
}

/** What this command is started again as: itself, or the DevKit of the machine once this one was removed. */
function programsOf(args: readonly string[]): Program[] {
  const { execArgv, execPath } = process;
  const options = new Set([...execArgv, '--no-env-file']);
  const own: Program = Bun.main.includes('$bunfs')
    ? { path: execPath, argv: [path.join(path.dirname(execPath), 'devkit'), ...args] }
    : { path: execPath, argv: [execPath, ...options, Bun.main, ...args] };
  const machine = Bun.which('devkit');
  return machine === null ? [own] : [own, { path: machine, argv: [machine, ...args] }];
}

/** A file only this process has: it is gone from the directory before anything is in it. */
function openPrivateFile(): number {
  const file = path.join(tmpdir(), `.stitchdevkit-rest-${process.pid}-${Date.now()}`);
  const descriptor = openSync(
    file,
    constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  unlinkSync(file);
  return descriptor;
}

async function sleepAs(
  args: readonly string[],
  stateRoot: string,
  state: ResumedRest,
  lease: HeldLease,
  stopped: AbortSignal | undefined,
): Promise<void> {
  const file = openPrivateFile();
  const kept: number[] = [];
  let giveBack = () => {};
  try {
    const { become, outliving } = loadLibc();
    const stateFd = outliving(file);
    kept.push(stateFd);
    const leaseFd = outliving(lease.fd);
    kept.push(leaseFd);
    const rest: Rest = {
      state: { ...state, leaseFd },
      restFile: runRestFile(stateRoot),
      repeatFile: repeatFile(stateRoot, state.waitId),
      stateFd,
      leaseWas: lease.fd,
      variable: RUN_REST_ENVIRONMENT,
      programs: programsOf(args),
      silentMs: 15_000,
      silentEachMs: 3_000,
      repeatMs: 60_000,
      lost: {
        message: `${COMMAND_NOT_STARTED_PREFIX}run-rest-lost: the DevKit this run waited with is gone, and there is no other on this machine`,
        exitCode: RUN_REFUSED_EXIT,
      },
    };
    /* Written at a position, so that the reader finds the file at its beginning. */
    writeFileSync(
      file,
      `(${sleepInLine.toString()})(${JSON.stringify(rest)}, ${loadLibc.toString()})`,
    );
    await flushNodeProcessStreams();
    /* A signal that came until now is heard in this turn, and the run ends by it as any other. */
    await new Promise((resolve) => setImmediate(resolve));
    if (stopped?.aborted) return;
    giveBack = endBySignals();
    become(
      {
        path: process.execPath,
        argv: [
          process.execPath,
          /* A bare Bun would read the settings of the directory it stands in, and start what they name. */
          '--config=/dev/null',
          '--no-env-file',
          '-e',
          `const {readSync,fstatSync}=process.getBuiltinModule('node:fs'),b=Buffer.alloc(fstatSync(${stateFd}).size);readSync(${stateFd},b,0,b.length,0);(0,eval)(b.toString())`,
          ...args,
        ],
      },
      {
        ...Object.fromEntries(
          Object.entries(Bun.env).filter(([name]) => !BUN_VARIABLES.test(name)),
        ),
        BUN_BE_BUN: '1',
      },
    );
    throw new Error('the system did not start it');
  } finally {
    giveBack();
    for (const descriptor of [file, ...kept]) closeSync(descriptor);
  }
}

/** The whole of an open file; empty for a number that is not one, inherited with the variable from another process. */
function textOf(descriptor: number): string {
  try {
    const facts = fstatSync(descriptor);
    if (!facts.isFile()) return '';
    const bytes = Buffer.alloc(facts.size);
    readSync(descriptor, bytes, 0, bytes.length, 0);
    return bytes.toString('utf8');
  } catch {
    // tolerates: the descriptor is not open, so this run did not sleep.
    return '';
  }
}

/** What the run knew before it slept, from the file it left open; `null` for one that did not sleep. */
async function resumedWait(): Promise<ResumedWait | null> {
  const named = Number(Bun.env[RUN_REST_ENVIRONMENT]);
  delete Bun.env[RUN_REST_ENVIRONMENT];
  if (!Number.isSafeInteger(named) || named < 3) return null;
  const state = ResumedRestSchema.safeParse(parseJsonOrNull(textOf(named)));
  if (!state.success) return null;
  closeSync(named);
  const entry = await resumeRunQueue(state.data);
  if (entry === null) return null;
  for (const [name, value] of Object.entries(state.data.hidden)) Bun.env[name] = value;
  /* Left where the wait ends, and once more by the command, for a run that failed before that. */
  let left: ReturnType<RunLineEntry['leave']> | undefined;
  const leave = () => {
    left ??= entry.leave();
    return left;
  };
  return { entry: { ...entry, leave }, state: state.data };
}

/** The sleep of the command this process was started for; `args` are those of `devkit`, `run` the first. */
export async function commandRest(args: readonly string[]): Promise<CommandRest> {
  const resumed = await resumedWait();
  const queuedAt = resumed === null ? new Date() : new Date(resumed.state.queuedAt);
  let isPossible = true;
  return {
    queuedAt,
    resumed,
    sleep: async (wait, lease, report, stopped) => {
      if (!isPossible) return;
      try {
        await sleepAs(
          args,
          lease.stateRoot,
          {
            schema: 'run-rest-state/v1',
            ...wait,
            waits: [...wait.waits],
            stateRoot: lease.stateRoot,
            leaseFd: lease.fd,
            queuedAt: queuedAt.toISOString(),
            mostWaits: MOST_WAITS,
            step: resumed?.state.step ?? begunStep(Bun.env),
            hidden: Object.fromEntries(
              Object.entries(Bun.env).flatMap(([name, value]) =>
                value !== undefined && BUN_VARIABLES.test(name) ? [[name, value]] : [],
              ),
            ),
            signal: null,
          },
          lease,
          stopped,
        );
      } catch (error) {
        /* It costs memory and nothing else, so the run goes on waiting as it is. */
        isPossible = false;
        report(`→ this run waits with its whole program: ${errorRecordText(error)}`);
      }
    },
  };
}
