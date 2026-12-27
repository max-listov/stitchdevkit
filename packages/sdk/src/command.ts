import { constants } from 'node:os';
import { env as processEnvironment } from 'node:process';
import {
  type NativeCommandOptions,
  type NativeCommandStopPolicy,
  runNativeCommand,
} from 'stitchkit/process';
import { translateNativeCommandError } from './command-error.ts';

/**
 * The system archiver at a fixed path and the PATH its compressor child resolves in: a
 * `tar` or `gzip` earlier in the caller's PATH cannot stand in for either. Archive bytes
 * that feed an integrity decision are read with this pair.
 */
export const TAR_EXECUTABLE = '/usr/bin/tar';
export const TAR_ENVIRONMENT = { PATH: '/usr/bin:/bin' };

/** The environment a command runs in; there is no default, because either answer is a decision. */
export type CommandEnvironment =
  'ambient' | { readonly declared: Readonly<Record<string, string>> };

/**
 * What the command leaves running in its process group once the leader exits. A helper
 * started on purpose (an `ssh` ControlPersist master, a detached unit) outlives the command
 * only when the caller says so and why; everything else is stopped with the leader.
 */
export type CommandDescendants = 'terminate-after-leader' | { readonly leave: string };

export type CommandOutput =
  | { readonly capture: { readonly maxBytes: number } }
  | {
      readonly stream: (
        bytes: Uint8Array,
        channel: 'stdout' | 'stderr',
        signal: AbortSignal,
      ) => void | Promise<void>;
      readonly maxBytes?: number;
    };

/** A stop of a command that shares the caller's group: only its leader can be signalled. */
export type CallerGroupStopPolicy = NativeCommandStopPolicy & {
  readonly target: 'leader';
};

/**
 * Whose process group the command runs in, which decides what the spec must say about what it
 * leaves behind. In a group of its own (the default) the command states `descendants`. In the
 * caller's group (`'caller'`, what an interactive command needs so that a Ctrl-C at the
 * terminal reaches it) there is nothing to state: the group is the caller's, only the leader
 * is ever stopped, and a spec that names `descendants` there is refused.
 */
type CommandGroup =
  | {
      readonly group?: 'own';
      readonly descendants: CommandDescendants;
      readonly stop?: NativeCommandStopPolicy;
      /**
       * `'terminate'` ends the group also when this process is killed and can run no cleanup. A
       * guard of StitchKit then leads the group. Without it a killed caller leaves the command
       * running.
       */
      readonly ownerLoss?: 'terminate';
    }
  | {
      readonly group: 'caller';
      readonly descendants?: never;
      readonly stop?: CallerGroupStopPolicy;
      readonly ownerLoss?: never;
    };

/**
 * Where the command's bytes go. `'inherit'` hands it the caller's stdin, stdout and stderr, so a
 * terminal stays a terminal and no byte passes through the runner; what only exists for pipes
 * (`stdin`, `drainTimeoutMs`, a byte budget, a sink) is refused with it.
 */
type CommandStreams =
  | {
      readonly output: CommandOutput;
      readonly stdin?: Uint8Array;
      /**
       * How long the output pipes may stay open after the leader exited. A holder that left the
       * group keeps them open; without the bound the command waits for it until its deadline.
       */
      readonly drainTimeoutMs?: number;
    }
  | {
      readonly output: 'inherit';
      readonly stdin?: never;
      readonly drainTimeoutMs?: never;
    };

interface CommandSpecShared {
  readonly argv: readonly [executable: string, ...args: string[]];
  readonly cwd?: string;
  readonly environment: CommandEnvironment;
  /** A finite deadline, 1 to 86 400 000 ms; a command without one needs a `signal`. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly cleanupTimeoutMs?: number;
  readonly onLeaderSettled?: NativeCommandOptions['onLeaderSettled'];
  /** Runs once right after the leader exists, with its pid; a throw stops the command with that error. */
  readonly onLeaderStarted?: NativeCommandOptions['onLeaderStarted'];
}

export type CommandSpec = CommandSpecShared & CommandGroup & CommandStreams;

export interface CommandOutcome {
  /** `null` when a signal ended the command; it is never read as a failure code of 1. */
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** The command left members in its group and the `terminate-after-leader` policy stopped them. */
  readonly descendantsStopped: boolean;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

export const MAX_COMMAND_TIMEOUT_MS = 86_400_000;

/** The process-group half of the native options; a spec that cannot be run in its group is refused. */
function groupOptions(
  spec: CommandSpec,
): Pick<NativeCommandOptions, 'group' | 'descendants' | 'ownerLoss'> {
  if (spec.group === 'caller') {
    if (spec.descendants !== undefined)
      throw new Error('command-descendants-refused-in-caller-group');
    return { group: 'caller' };
  }
  if (
    !spec.descendants ||
    (spec.descendants !== 'terminate-after-leader' && !spec.descendants.leave.trim())
  )
    throw new Error('command-descendants-undeclared');
  return {
    descendants:
      spec.descendants === 'terminate-after-leader' ? 'terminate-after-leader' : 'leave',
    ...(spec.ownerLoss === undefined ? {} : { ownerLoss: spec.ownerLoss }),
  };
}

/** The stdio half of the native options; what pipes alone provide is refused with `'inherit'`. */
function streamOptions(spec: CommandSpec): Partial<NativeCommandOptions> {
  if (spec.output === 'inherit') {
    if (spec.stdin !== undefined)
      throw new Error('command-inherited-output-refuses-stdin');
    if (spec.drainTimeoutMs !== undefined)
      throw new Error('command-inherited-output-refuses-drain-bound');
    return { stdio: 'inherit' };
  }
  const capture = 'capture' in spec.output;
  const maxBytes = capture ? spec.output.capture.maxBytes : spec.output.maxBytes;
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0))
    throw new Error('command-output-budget-invalid');
  return {
    capture,
    ...(capture
      ? { maxOutputBytes: spec.output.capture.maxBytes }
      : {
          onOutput: spec.output.stream,
          ...(spec.output.maxBytes === undefined
            ? {}
            : { maxOutputBytes: spec.output.maxBytes }),
        }),
    ...(spec.stdin === undefined
      ? {}
      : { stdin: spec.stdin, maxStdinBytes: Math.max(1, spec.stdin.byteLength) }),
    ...(spec.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: spec.drainTimeoutMs }),
  };
}

/**
 * The one runner of a finite command. Every policy a command can differ in is a required
 * field of the spec: a default that changes under a caller (a library's process-group
 * policy did, once) must not change what a build, a gate or a host command does.
 */
export async function runFiniteCommand(spec: CommandSpec): Promise<CommandOutcome> {
  const [executable, ...args] = spec.argv;
  if (!executable) throw new Error('Command must name an executable');
  const group = groupOptions(spec);
  if (!spec.environment) throw new Error('command-environment-undeclared');
  if (!spec.output) throw new Error('command-output-undeclared');
  if (spec.timeoutMs === undefined && spec.signal === undefined)
    throw new Error('command-deadline-undeclared');
  if (
    spec.timeoutMs !== undefined &&
    (!Number.isSafeInteger(spec.timeoutMs) ||
      spec.timeoutMs <= 0 ||
      spec.timeoutMs > MAX_COMMAND_TIMEOUT_MS)
  )
    throw new Error('command-timeout-budget-invalid');
  const streams = streamOptions(spec);
  let result: Awaited<ReturnType<typeof runNativeCommand>>;
  try {
    result = await runNativeCommand({
      executable,
      args,
      ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
      ...(spec.environment === 'ambient'
        ? { envPolicy: 'ambient' }
        : { envPolicy: 'declared-only', env: { ...spec.environment.declared } }),
      ...group,
      ...streams,
      ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
      ...(spec.signal === undefined ? {} : { signal: spec.signal }),
      ...(spec.stop === undefined ? {} : { stop: spec.stop }),
      ...(spec.cleanupTimeoutMs === undefined
        ? {}
        : { cleanupTimeoutMs: spec.cleanupTimeoutMs }),
      ...(spec.onLeaderSettled === undefined
        ? {}
        : { onLeaderSettled: spec.onLeaderSettled }),
      ...(spec.onLeaderStarted === undefined
        ? {}
        : { onLeaderStarted: spec.onLeaderStarted }),
    });
  } catch (error) {
    translateNativeCommandError(error, executable, spec.cwd);
  }
  return {
    exitCode: result.exitCode,
    signal: result.signal,
    descendantsStopped: result.descendantsStopped,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/**
 * The captured text of one channel; whether to trim is the caller's choice. Bytes that are
 * not valid UTF-8 are refused unless the caller says `invalid: 'replace'`, which reads a
 * channel that can legitimately carry foreign bytes (a file name from `git`) with U+FFFD in
 * their place.
 */
export function commandText(
  outcome: CommandOutcome,
  channel: 'stdout' | 'stderr',
  options: { readonly trim: boolean; readonly invalid?: 'refuse' | 'replace' },
): string {
  const text = new TextDecoder('utf-8', { fatal: options.invalid !== 'replace' }).decode(
    outcome[channel],
  );
  return options.trim ? text.trim() : text;
}

/**
 * Inherited Bun inspector variables that must not leak from an editor terminal into automated
 * DevKit runs, gates or verifiers: a stale `BUN_INSPECT_CONNECT_TO` socket triggers a Bun/JSC
 * `SIGABRT` during `--parallel`/`--isolate` global object GC, and a live inspector attaches
 * automated workers to an interactive debugger.
 */
export const BUN_INSPECTOR_STRIPPED_ENVIRONMENT: Readonly<Record<string, undefined>> = {
  BUN_INSPECT: undefined,
  BUN_INSPECT_CONNECT_TO: undefined,
  BUN_INSPECT_NOTIFY: undefined,
  BUN_INSPECT_PRELOAD: undefined,
};

/** Ambient process environment for the active runtime (Bun or Node). */
export function currentProcessEnvironment(): Readonly<
  Record<string, string | undefined>
> {
  return typeof Bun !== 'undefined' ? Bun.env : processEnvironment;
}

/**
 * The caller's environment with inherited Bun inspector variables stripped and optional `additions`
 * laid over it so explicit additions still win.
 */
export function ambientEnvironmentWithoutInspector(
  additions: Readonly<Record<string, string | undefined>> = {},
  ambient: Readonly<Record<string, string | undefined>> = currentProcessEnvironment(),
): CommandEnvironment {
  return declaredEnvironment({
    ...ambient,
    ...BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
    ...additions,
  });
}

/** A native command's environment is exactly its defined values; `undefined` is not a declaration. */
export function declaredEnvironment(
  values: Readonly<Record<string, string | undefined>>,
): CommandEnvironment {
  const declared: Record<string, string> = {};
  for (const [name, value] of Object.entries(values))
    if (value !== undefined) declared[name] = value;
  return { declared };
}

/**
 * The caller's environment with `additions` laid over it, as the declared environment of a
 * command. The runner knows only ambient or declared; a command that must see the ambient
 * values plus a few of its own states the union here, where the reader can see it.
 */
export function ambientEnvironmentWith(
  additions: Readonly<Record<string, string | undefined>>,
): CommandEnvironment {
  return declaredEnvironment({ ...currentProcessEnvironment(), ...additions });
}

/** The status a shell reports for a command killed by `signal`: 128 plus the signal's number. */
export function signalExitStatus(signal: string | null): number {
  for (const [name, number] of Object.entries(constants.signals))
    if (name === signal) return 128 + number;
  return 128;
}

/** Insist on a zero exit; a signal is named instead of being read as a code. */
export function requireExitZero(outcome: CommandOutcome, label: string): void {
  if (outcome.exitCode === 0) return;
  const how =
    outcome.exitCode === null ? `terminated by ${outcome.signal}` : `${outcome.exitCode}`;
  const stderr = commandText(outcome, 'stderr', { trim: true });
  throw new Error(`Command failed (${how}): ${label}${stderr ? `\n${stderr}` : ''}`);
}
