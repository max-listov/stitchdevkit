import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { BUN_INSPECTOR_STRIPPED_ENVIRONMENT } from '../../../src/command.ts';
import {
  type CommandDescendants,
  type CommandEnvironment,
  commandText,
  declaredEnvironment,
  runFiniteCommand,
} from '../../../src/index.ts';
import type { BuildAdmissionTurn } from '../build/build-admission-order.ts';
import {
  type GuardedBuildCommand,
  runBuildResourceCommand,
} from '../build/build-resource-command.ts';
import type { BuildResourceLimits } from '../build/build-resource-limits.ts';
import type { LocalMemoryAdmissionMode } from '../build/local-memory-admission-mode.ts';
import { renderReleaseProgress } from '../progress/progress-render.ts';
import {
  activeReleaseProgress,
  progressText,
  type ReleaseProgressBody,
} from '../progress/progress-stream.ts';
import { operatorCommandDescriptor, writeOperatorDescriptor } from './command-output.ts';
import { activeStageLog } from './stage-log.ts';

/**
 * The longest a stage command runs when its stage has no measured bound: the runner's own
 * ceiling. A build or a gate is bounded by its build-resource scope or its caller's signal;
 * this value says that nothing shorter was decided.
 */
export const STAGE_COMMAND_CEILING_MS = 86_400_000;

/** The deadline a stage query (a `git` read, a probe) and the output budget of a stage command state. */
export const STAGE_QUERY_TIMEOUT_MS = 60_000;
export const STAGE_OUTPUT_MAX_BYTES = 1_048_576;

/**
 * The bytes a stage admits when it reads repository content the plan must see whole: a list of
 * tracked or changed paths, or a committed file the engine parses. Its size is data, while
 * `STAGE_OUTPUT_MAX_BYTES` bounds a stage command's diagnostics — a consumer's tree that outgrows
 * the diagnostic budget is not a stage failure. A single object read may state the object's own
 * size instead (`readGitText`); a path list has no such size and this ceiling stands for it.
 */
export const REPOSITORY_CONTENT_MAX_BYTES = 64 * 1024 * 1024;

/** A stage command is bounded by a deadline, by the caller's signal, or by both. */
type StageDeadline =
  | { timeoutMs: number; signal?: AbortSignal }
  | { timeoutMs?: number; signal: AbortSignal };

export interface StageCommandBase {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  stdin?: string | Uint8Array;
  /** What the command leaves running once its leader exits; there is no default. */
  descendants: CommandDescendants;
  /** Local parity checks must never let Bun fetch an undeclared import. */
  disableBunAutoInstall?: boolean;
  /** Internal host tools use a fixed resolver; declarations keep their own discovery. */
  pathPolicy?: 'ambient' | 'bounded-system';
  /**
   * `declared-only` runs the command with exactly the given environment.
   *
   * Everything else spreads `Bun.env`, which is why "the build sees declared
   * names and nothing else" was false while the restriction lived only in a
   * helper nobody called: the value was there whether or not it was declared.
   */
  envPolicy?: 'ambient' | 'declared-only' | 'captured';
}

/**
 * A command a stage runs for the operator: its argv is echoed, its output reaches the
 * operator descriptors and the stage log, a build-resource class bounds it when the node
 * declares one, and a non-zero exit is a failure.
 */
export type StageOperatorInput = StageCommandBase &
  StageDeadline & {
    output: 'operator';
    buildResourceClass?: string;
    buildResourceLimits?: BuildResourceLimits;
    /** The build's turn in its wave: when it may ask for a slot, and how it says it holds one. */
    admission?: BuildAdmissionTurn;
    /** Keep resolver/package-manager diagnostics in the thrown local-check error. */
    preserveFailureOutput?: boolean;
    /** The streamed output is bounded only when the stage states a budget. */
    maxOutputBytes?: number;
    /** A file that receives the same output bytes the operator sees, appended. */
    outputCopy?: string;
    /** How the machine's local memory admission let the command start, said once when it does. */
    onLocalAdmission?: (admission: {
      mode: LocalMemoryAdmissionMode;
      waitedMs: number;
    }) => void;
    /** The command's leader exists, with its pid, which leads the command's own process group. */
    onLeaderStarted?: (pid: number) => void;
  };

/**
 * A command whose answer the stage reads: nothing is echoed or logged. `exit` states whether
 * a non-zero exit is a failure (`require-zero`) or an answer the caller judges (`judge`).
 */
export type StageCaptureInput = StageCommandBase &
  StageDeadline & {
    output: {
      /**
       * `trim: false` keeps the answer's bytes as written: a NUL-separated listing
       * (`git status -z`) begins with a record whose first column may be a space.
       */
      readonly capture: { readonly maxBytes: number; readonly trim?: boolean };
      readonly exit: 'require-zero' | 'judge';
    };
  };

type StageCommandInput = StageOperatorInput | StageCaptureInput;

/** The seam a stage reads a command's answer through, so a test can answer in its place. */
export type StageCapture = (input: StageCaptureInput) => Promise<CapturedCommand>;

/** The seam a stage runs an operator command through. */
export type StageRun = (input: StageOperatorInput) => Promise<void>;

/** The trimmed text of a finished capture; a signal death never reaches this shape. */
export interface CapturedCommand {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const SUPPORTED_SYSTEM_COMMAND_DIRECTORIES =
  process.platform === 'darwin'
    ? ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
    : ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];

/**
 * Engine commands never trust an ambient or caller-selected executable path.
 * The running Bun directory is retained for engine operations that invoke Bun;
 * every other location is a fixed host path.
 */
export function boundedEngineCommandPath(): string {
  return [
    ...new Set([path.dirname(process.execPath), ...SUPPORTED_SYSTEM_COMMAND_DIRECTORIES]),
  ].join(path.delimiter);
}

function engineEnvironmentRecord(
  additions: Record<string, string | undefined>,
  ambient: Readonly<Record<string, string | undefined>> = Bun.env,
): Record<string, string | undefined> {
  return {
    ...ambient,
    ...BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
    ...additions,
    PATH: boundedEngineCommandPath(),
  };
}

type StageEnvironmentPolicy = Pick<StageCommandBase, 'env' | 'envPolicy' | 'pathPolicy'>;

/** The environment record a stage command runs in, with inherited Bun inspector variables stripped. */
export function commandEnvironment(
  input: StageEnvironmentPolicy,
  ambient: Readonly<Record<string, string | undefined>> = Bun.env,
): Record<string, string | undefined> {
  if (input.envPolicy === 'captured') return { ...input.env };
  if (input.envPolicy === 'declared-only') {
    return { ...input.env, PATH: boundedEngineCommandPath() };
  }
  if (input.pathPolicy === 'bounded-system') {
    return engineEnvironmentRecord(input.env ?? {}, ambient);
  }
  return { ...ambient, ...BUN_INSPECTOR_STRIPPED_ENVIRONMENT, ...input.env };
}

/** What `commandEnvironment` chose, in the form the one runner takes. */
function stageEnvironment(input: StageEnvironmentPolicy): CommandEnvironment {
  return declaredEnvironment(commandEnvironment(input));
}

/**
 * The echoed line, with what argv alone does not carry.
 *
 * `git add --all` writes whichever index `GIT_INDEX_FILE` names, and argv is the
 * same line either way. A reader of the release log therefore cannot tell a
 * command that stages into a scratch index from one that stages into the
 * operator's review buffer — measured: a careful reader of this output filed a
 * defect against the engine for writing an index it has never written, because
 * the only thing shown was the half that does not decide. The path is named
 * rather than labelled, so the line states where the write went instead of
 * asserting what kind of place it is.
 */
export function formatCommand(
  input: Pick<
    StageCommandBase,
    'command' | 'args' | 'cwd' | 'env' | 'disableBunAutoInstall'
  >,
): string {
  const argv = [input.command, ...commandArguments(input)].join(' ');
  const index = input.env?.GIT_INDEX_FILE;
  return index === undefined ? argv : `${argv} [index: ${index}]`;
}

function commandArguments(
  input: Pick<StageCommandBase, 'command' | 'args' | 'disableBunAutoInstall'>,
): string[] {
  const executable = input.command.split(/[\\/]/).at(-1);
  return input.disableBunAutoInstall && (executable === 'bun' || executable === 'bun.exe')
    ? ['--no-install', ...input.args]
    : input.args;
}

/** An operator command that ended without success, with the exit code it ended with (null for a signal). */
export class StageCommandFailed extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
  ) {
    super(message);
  }
}

function failureText(exitCode: number | null, signal: string | null): string {
  return exitCode === null ? `terminated by ${signal}` : String(exitCode);
}

/**
 * The one stage-command runner. An operator command is echoed, logged and scoped; a
 * capture reads a query's answer. Both run through `runFiniteCommand`, so the descendants
 * policy, the output budget and the deadline are the caller's stated decisions.
 */
export function runStageCommand(input: StageOperatorInput): Promise<void>;
export function runStageCommand(input: StageCaptureInput): Promise<CapturedCommand>;
export function runStageCommand(
  input: StageCommandInput,
): Promise<void> | Promise<CapturedCommand> {
  if (input.output === 'operator')
    return runBuildResourceCommand(input, runOperatorCommand);
  return captureStageCommand(input);
}

function encodeCommandStdin(stdin: string | Uint8Array): Uint8Array {
  return typeof stdin === 'string' ? new TextEncoder().encode(stdin) : stdin;
}

async function captureStageCommand(input: StageCaptureInput): Promise<CapturedCommand> {
  const outcome = await runFiniteCommand({
    argv: [input.command, ...commandArguments(input)],
    cwd: input.cwd,
    environment: stageEnvironment(input),
    descendants: input.descendants,
    output: { capture: { maxBytes: input.output.capture.maxBytes } },
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    ...(input.stdin === undefined ? {} : { stdin: encodeCommandStdin(input.stdin) }),
  });
  if (outcome.exitCode === null)
    throw new Error(
      `Command failed (${failureText(null, outcome.signal)}): ${formatCommand(input)}`,
    );
  const result: CapturedCommand = {
    exitCode: outcome.exitCode,
    stdout: commandText(outcome, 'stdout', {
      trim: input.output.capture.trim ?? true,
      invalid: 'replace',
    }),
    stderr: commandText(outcome, 'stderr', { trim: true, invalid: 'replace' }),
  };
  if (input.output.exit === 'require-zero' && result.exitCode !== 0)
    throw new Error(
      `Command failed (${result.exitCode}): ${formatCommand(input)}\n${result.stderr}`,
    );
  return result;
}

async function runOperatorCommand(
  input: StageOperatorInput,
  guard?: GuardedBuildCommand,
): Promise<void> {
  const command = guard?.label ?? formatCommand(input);
  input.signal?.throwIfAborted();
  if (!guard)
    await writeOperatorDescriptor(
      operatorCommandDescriptor('stdout'),
      new TextEncoder().encode(`→ ${command}\n`),
      input.signal,
    );
  const log = activeStageLog();
  const logCommandId = log?.commandStarted(command, guard !== undefined);
  /* Outside an engine stage the operator's stream records the command; inside one the stage log does. */
  const progress = log ? null : activeReleaseProgress();
  const visibleCommand = progressText(log?.redact(command) ?? command);
  const startedAt = performance.now();
  const commandId = guard ? (logCommandId ?? randomUUID()) : undefined;
  if (guard && commandId !== undefined) {
    guard.admission.observe((notice) => {
      const context = { commandId, className: guard.className, notice };
      const event: Extract<ReleaseProgressBody, { kind: 'build.admission' }> = {
        kind: 'build.admission',
        stage: log?.buildAdmission(context) ?? null,
        command: visibleCommand,
        ...context,
      };
      if (progress) progress.emit(event);
      else {
        const line = renderReleaseProgress(event);
        if (line !== null) console.log(line);
      }
      if (notice.status === 'admitted') {
        console.log(`→ ${visibleCommand}`);
        progress?.record({
          kind: 'command.started',
          stage: null,
          command: visibleCommand,
          commandId,
        });
      }
    });
  } else {
    progress?.record({ kind: 'command.started', stage: null, command: visibleCommand });
  }
  let exitCode: number | null = null;
  let failureOutput = '';
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const record = (value: string, channel: 'stdout' | 'stderr') => {
    if (logCommandId) log?.output(logCommandId, value, channel);
    // Failure diagnostics retain a bounded tail without limiting command output.
    if (input.preserveFailureOutput && !log)
      failureOutput = (failureOutput + value).slice(-1_048_576);
  };
  let settlement: Promise<void> | undefined;
  const finishScope = () => (settlement ??= guard?.settle() ?? Promise.resolve());
  const failures: unknown[] = [];
  try {
    const result = await runFiniteCommand({
      argv: [input.command, ...commandArguments(input)],
      cwd: input.cwd,
      environment: stageEnvironment(input),
      descendants: input.descendants,
      output: {
        maxBytes: input.maxOutputBytes,
        stream: async (bytes, channel, signal) => {
          if (guard && !guard.admission.admitted) await guard.admission.read();
          await writeOperatorDescriptor(
            operatorCommandDescriptor(channel),
            bytes,
            signal,
          );
          if (input.outputCopy) appendFileSync(input.outputCopy, bytes, { mode: 0o640 });
          record(decoders[channel].decode(bytes, { stream: true }), channel);
        },
      },
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      ...(input.stdin === undefined ? {} : { stdin: encodeCommandStdin(input.stdin) }),
      ...(input.onLeaderStarted === undefined
        ? {}
        : {
            onLeaderStarted: ({ pid }: { pid: number }) => input.onLeaderStarted?.(pid),
          }),
      ...(guard === undefined
        ? {}
        : { cleanupTimeoutMs: 12_000, onLeaderSettled: () => finishScope() }),
    });
    input.signal?.throwIfAborted();
    for (const channel of ['stdout', 'stderr'] satisfies ('stdout' | 'stderr')[]) {
      const tail = decoders[channel].decode();
      if (tail) record(tail, channel);
    }
    exitCode = result.exitCode;
    if (exitCode !== 0)
      throw new StageCommandFailed(
        `Command failed (${failureText(result.exitCode, result.signal)}): ${command}${failureOutput.trim() ? `\n${failureOutput.trim()}` : ''}`,
        result.exitCode,
      );
  } catch (error) {
    failures.push(error);
  } finally {
    try {
      await finishScope();
    } catch (cause) {
      if (!failures.includes(cause)) failures.push(cause);
    }
    try {
      await guard?.finishAdmission();
    } catch (cause) {
      if (!failures.includes(cause)) failures.push(cause);
    }
    try {
      if (failures.length > 0 && (!guard || guard.admission.admitted))
        log?.failure(`Command failed: ${command}`);
      const workMs = guard
        ? guard.admission.durationMs
        : Math.round(performance.now() - startedAt);
      if (logCommandId) log?.commandFinished(logCommandId, exitCode, workMs);
      if (!guard || guard.admission.admitted)
        progress?.record({
          kind: 'command.finished',
          stage: null,
          command: visibleCommand,
          ...(commandId === undefined ? {} : { commandId }),
          exitCode,
          ...(workMs === undefined ? {} : { durationMs: workMs }),
        });
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, 'Command execution and settlement failed');
}
