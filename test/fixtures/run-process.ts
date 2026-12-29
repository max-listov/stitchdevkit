import { afterEach } from 'bun:test';
import {
  ambientEnvironmentWith,
  type CommandEnvironment,
  type CommandOutcome,
  commandText,
  runFiniteCommand,
} from '../../packages/sdk/src/command.ts';
import {
  NODE_ROOT_ENVIRONMENT,
  REFUSE_REAL_NODE_ROOT_ENVIRONMENT,
} from '../../packages/sdk/src/node-target-root.ts';
import { untilRead } from './until.ts';

type CommandResult = { exitCode: number; stdout: string; stderr: string };

/** What a test may vary about one command; everything else is fixed by `runProcess`. */
interface CommandCapturePolicy {
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  /** The complete environment of the command, beside the node root of the test; without it the caller's environment is inherited. */
  environment?: Record<string, string>;
  /** The caller's environment with these values laid over it; `undefined` leaves a name as it is. */
  environmentWith?: Record<string, string | undefined>;
  /** Bytes written to the command's standard input, which is then closed; without it, none. */
  stdin?: Uint8Array;
  /** The text exactly as the command wrote it, not trimmed. */
  exact?: boolean;
  /**
   * Why the command may leave a helper running in its group (a detached launcher, a daemon it
   * starts on purpose); without it everything the leader left is stopped with it.
   */
  leaves?: string;
  /** How long the output pipes may stay open after the leader exited; for a command that `leaves`. */
  drainTimeoutMs?: number;
}

/** The part of a spawned process whose output and exit a test reads. */
interface SpawnedProcess {
  readonly exited: Promise<number>;
  readonly stdout?: ReadableStream<Uint8Array> | undefined;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
}

const COMMAND_TIMEOUT_MS = 60_000;
const COMMAND_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * The whole text of one pipe of a process the test spawned itself, exactly as written and not
 * trimmed. A pipe the process did not open (`'ignore'`, `'inherit'`) reads as empty. This is
 * the one place a test turns a child's stream into text: a test that needs one pipe alone,
 * because it reads the other while the process runs, calls this; a test that wants the exit
 * and both pipes calls `collectProcess`.
 */
export async function streamText(
  stream: ReadableStream<Uint8Array> | undefined,
): Promise<string> {
  return stream ? await new Response(stream).text() : '';
}

async function streamBytes(
  stream: ReadableStream<Uint8Array> | undefined,
): Promise<Uint8Array> {
  return stream
    ? new Uint8Array(await new Response(stream).arrayBuffer())
    : new Uint8Array();
}

/**
 * The exit code and the whole of both streams of a process the test spawned itself, read
 * concurrently so a full pipe cannot hold the exit back. A stream the process did not pipe
 * reads as empty. The text is exactly what was written, not trimmed.
 *
 * The caller owns the process: this waits for it and starts nothing, so a process that has
 * to be stopped (a signal, a deadline) is stopped by the test before it awaits the result,
 * and what the process leaves running is the caller's to state and reap.
 */
export async function collectProcess(child: SpawnedProcess): Promise<CommandResult> {
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    streamText(child.stdout),
    streamText(child.stderr),
  ]);
  return { exitCode, stdout, stderr };
}

/** `collectProcess` for a process whose output is bytes a test compares exactly, not text. */
export async function collectProcessBytes(child: SpawnedProcess): Promise<{
  exitCode: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
}> {
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    streamBytes(child.stdout),
    streamBytes(child.stderr),
  ]);
  return { exitCode, stdout, stderr };
}

/**
 * What a command keeps of its test whatever environment it states: the node root of the run, and that
 * it may not touch the machine the tests run on. A test of a clean environment left both out, and each
 * run of the suite wrote runs of its own into the history of the machine.
 */
function nodeOfTheTest(): Record<string, string> {
  return Object.fromEntries(
    [REFUSE_REAL_NODE_ROOT_ENVIRONMENT, NODE_ROOT_ENVIRONMENT].flatMap((name) => {
      const value = Bun.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

function commandEnvironment(policy: CommandCapturePolicy): CommandEnvironment {
  if (policy.environment !== undefined && policy.environmentWith !== undefined)
    throw new Error('A command states `environment` or `environmentWith`, not both');
  if (policy.environment !== undefined)
    return { declared: { ...nodeOfTheTest(), ...policy.environment } };
  if (policy.environmentWith !== undefined)
    return ambientEnvironmentWith(policy.environmentWith);
  return 'ambient';
}

async function executeProcess(
  argv: readonly [string, ...string[]],
  cwd: string,
  policy: CommandCapturePolicy,
): Promise<{ outcome: CommandOutcome; exitCode: number }> {
  const outcome = await runFiniteCommand({
    argv,
    cwd,
    environment: commandEnvironment(policy),
    descendants:
      policy.leaves === undefined ? 'terminate-after-leader' : { leave: policy.leaves },
    output: { capture: { maxBytes: policy.maxOutputBytes ?? COMMAND_OUTPUT_MAX_BYTES } },
    timeoutMs: policy.timeoutMs ?? COMMAND_TIMEOUT_MS,
    ...(policy.stdin === undefined ? {} : { stdin: policy.stdin }),
    ...(policy.drainTimeoutMs === undefined
      ? {}
      : { drainTimeoutMs: policy.drainTimeoutMs }),
    ...(policy.signal === undefined ? {} : { signal: policy.signal }),
  });
  if (outcome.exitCode === null)
    throw new Error(`Command terminated by signal: ${outcome.signal}`);
  return { outcome, exitCode: outcome.exitCode };
}

/**
 * Run a command to completion under the production bounded runner: a timeout across exit and
 * inherited pipes, capped output, and a refusal of a signal death. Output is trimmed unless the
 * policy says `exact`. A helper the command leaves in its group is stopped with it, unless the
 * policy states why it `leaves` one.
 */
export async function runProcess(
  argv: readonly [string, ...string[]],
  cwd: string,
  policy: CommandCapturePolicy = {},
): Promise<CommandResult> {
  const { outcome, exitCode } = await executeProcess(argv, cwd, policy);
  const trim = policy.exact !== true;
  return {
    exitCode,
    stdout: commandText(outcome, 'stdout', { trim }),
    stderr: commandText(outcome, 'stderr', { trim }),
  };
}

/** `runProcess` for a command whose output is bytes a test compares exactly, not text. */
export async function runProcessBytes(
  argv: readonly [string, ...string[]],
  cwd: string,
  policy: CommandCapturePolicy = {},
): Promise<{ exitCode: number; stdout: Uint8Array; stderr: Uint8Array }> {
  const { outcome, exitCode } = await executeProcess(argv, cwd, policy);
  return {
    exitCode,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
  };
}

function failure(result: CommandResult, argv: readonly string[]): Error {
  const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
  return new Error(
    `Command failed (${result.exitCode}): ${argv.join(' ')}${output ? `\n${output}` : ''}`,
  );
}

/**
 * The failure of a nested `bun test` run, its failed tests first.
 *
 * Bun prints a failed test as its code frame, `error:` and stack, then `(fail) <name>`, after
 * whatever the test logged. A runner keeps a failure's first and last kilobyte, so an error that
 * led with the whole output kept the nested header and the log of a release in front and the
 * stack behind, and dropped the one line that said what failed. Each failed test's block — from its
 * code frame or `error:` to its `(fail)` line, the last 60 lines at most — leads; the whole output
 * follows.
 */
export function nestedTestFailure(result: CommandResult): Error {
  const lines = [result.stdout, result.stderr].filter(Boolean).join('\n').split('\n');
  const blocks: string[] = [];
  let start = 0;
  for (const [index, line] of lines.entries()) {
    if (/^\((pass|skip|todo)\) /.test(line) || /^\S+\.(ts|tsx|js|mjs):$/.test(line)) {
      start = index + 1;
      continue;
    }
    if (!line.startsWith('(fail) ')) continue;
    const block = lines.slice(start, index + 1);
    const opening = block.findIndex(
      (text) => /^\s*\d+ \| /.test(text) || /^(error|Error)\b/.test(text),
    );
    blocks.push(
      block
        .slice(opening === -1 ? 0 : opening)
        .slice(-60)
        .join('\n'),
    );
    start = index + 1;
  }
  const output = lines.join('\n');
  return new Error(
    blocks.length > 0
      ? `${blocks.join('\n\n')}\n\nnested output (exit ${result.exitCode}):\n${output}`
      : `nested run exited ${result.exitCode}:\n${output}`,
  );
}

/** Run a command that must succeed; returns its trimmed stdout (exact with `exact`). */
export async function requireProcess(
  argv: readonly [string, ...string[]],
  cwd: string,
  policy: CommandCapturePolicy = {},
): Promise<string> {
  const result = await runProcess(argv, cwd, policy);
  if (result.exitCode !== 0) throw failure(result, argv);
  return result.stdout;
}

/** What a test may vary about a command it runs while it holds the thread. */
type SyncCapturePolicy = Pick<
  CommandCapturePolicy,
  'timeoutMs' | 'maxOutputBytes' | 'environment' | 'environmentWith' | 'stdin' | 'exact'
> & {
  /** The user and group the command runs as, for a test of what another user can read or write. */
  uid?: number;
  gid?: number;
};

/**
 * Run a short command to completion while the test holds the thread, where an `await` cannot be
 * written (a helper that returns at once, a `describe` body). Deadline and output cap as in
 * `runProcess`; the command is a leaf (`git`, `tar`, `mkfifo`, `readlink`): it has no group of its
 * own to stop, so one that starts a helper is run with `runProcess`.
 */
export function runProcessSync(
  argv: readonly [string, ...string[]],
  cwd: string,
  policy: SyncCapturePolicy = {},
): CommandResult {
  const environment = commandEnvironment(policy);
  const result = Bun.spawnSync([...argv], {
    cwd,
    stdin: policy.stdin ?? 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: policy.timeoutMs ?? COMMAND_TIMEOUT_MS,
    maxBuffer: policy.maxOutputBytes ?? COMMAND_OUTPUT_MAX_BYTES,
    env: environment === 'ambient' ? { ...Bun.env } : environment.declared,
    ...(policy.uid === undefined ? {} : { uid: policy.uid }),
    ...(policy.gid === undefined ? {} : { gid: policy.gid }),
  });
  if (
    result.exitCode === null ||
    result.exitedDueToTimeout ||
    result.exitedDueToMaxBuffer
  )
    throw new Error(
      `Command ended by ${result.signalCode ?? 'a bound'}: ${argv.join(' ')}`,
    );
  const text = (bytes: Uint8Array) => {
    const decoded = new TextDecoder().decode(bytes);
    return policy.exact === true ? decoded : decoded.trim();
  };
  return {
    exitCode: result.exitCode,
    stdout: text(result.stdout),
    stderr: text(result.stderr),
  };
}

/** `requireProcess` for `runProcessSync`. */
export function requireProcessSync(
  argv: readonly [string, ...string[]],
  cwd: string,
  policy: SyncCapturePolicy = {},
): string {
  const result = runProcessSync(argv, cwd, policy);
  if (result.exitCode !== 0) throw failure(result, argv);
  return result.stdout;
}

/** A process a test started to observe, and what it takes to know it is gone. */
interface UnderTest {
  readonly pid: number;
  readonly argv: readonly string[];
  /** Whether the process leads a group of its own, so that the whole group is the thing to stop. */
  readonly ownGroup: boolean;
}

const UNDER_TEST_TERM_GRACE_MS = 2_000;
const UNDER_TEST_KILL_WAIT_MS = 5_000;

const underTest = new Set<UnderTest>();
let hookPending = false;
let exitHookInstalled = false;

function isAlive(entry: UnderTest): boolean {
  try {
    process.kill(entry.ownGroup ? -entry.pid : entry.pid, 0);
    return true;
  } catch (error) {
    // tolerates: `ESRCH` is the answer being asked for (the group is gone); only `EPERM` means a member still lives.
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

function signalGroup(entry: UnderTest, signal: 'SIGTERM' | 'SIGKILL'): void {
  try {
    process.kill(entry.ownGroup ? -entry.pid : entry.pid, signal);
  } catch (error) {
    // tolerates: the last member left between the check and the signal, which is what the signal was for.
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH'))
      throw error;
  }
}

async function isGone(entry: UnderTest, withinMs: number): Promise<boolean> {
  try {
    await untilRead(
      () => isAlive(entry),
      (alive) => !alive,
      withinMs,
      `the process group of ${entry.argv.join(' ')} left`,
    );
    return true;
  } catch {
    // tolerates: a bound that passed is the answer "not gone"; the caller escalates.
    return false;
  }
}

/** Stop one group: TERM, a short grace, then KILL. Returns whether anything was alive to stop. */
async function stopEntry(entry: UnderTest): Promise<boolean> {
  if (!isAlive(entry)) return false;
  signalGroup(entry, 'SIGTERM');
  if (await isGone(entry, UNDER_TEST_TERM_GRACE_MS)) return true;
  signalGroup(entry, 'SIGKILL');
  if (!(await isGone(entry, UNDER_TEST_KILL_WAIT_MS)))
    throw new Error(
      `A process under test survived SIGKILL: ${entry.argv.join(' ')} (pid ${entry.pid})`,
    );
  return true;
}

/**
 * Stop what `spawnUnderTest` started, once the test is over: every process group still alive is
 * stopped (TERM, then KILL) and the test fails, naming each, because a test that ends with a
 * live group has left a process behind. A group the test has already stopped, or that left by
 * itself, is not an offence.
 */
async function settleUnderTest(): Promise<void> {
  hookPending = false;
  const entries = [...underTest];
  underTest.clear();
  const leaked: string[] = [];
  for (const entry of entries)
    if (await stopEntry(entry)) leaked.push(`${entry.argv.join(' ')} (pid ${entry.pid})`);
  if (leaked.length > 0)
    throw new Error(
      `The test ended with a live process group; it was stopped: ${leaked.join('; ')}`,
    );
}

function installHooks(): void {
  if (!hookPending) {
    try {
      afterEach(settleUnderTest);
      hookPending = true;
    } catch {
      // tolerates: outside the test runner (a fixture program) there is no test to end; `stopProcessGroup` and the exit hook below own the cleanup.
    }
  }
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on('exit', () => {
      for (const entry of underTest) signalGroup(entry, 'SIGKILL');
    });
  }
}

/**
 * Start a process a test observes while it runs (a service, a holder of a lock, a process the
 * test sends a signal to). It is what `Bun.spawn` is, with the part a test forgets done once:
 *
 * - it leads a process group of its own (`detached`, unless the caller says `detached: false`,
 *   which tracks the leader alone), so what it starts is part of it and can be stopped with it;
 * - it is registered for the test that started it, and when that test ends the group is stopped,
 *   TERM then KILL, and the test fails naming it: a test states its own end of the process
 *   (`await stopProcessGroup(child)`, or a kill it awaits) before it returns;
 * - a process started where no test runs (a fixture program) is stopped by `stopProcessGroup`
 *   or, at the latest, when the program exits.
 *
 * Start it in the test body (or a helper the body calls), not at import: the registration ends
 * with the test that made it. The test states the end itself, in its body (a `finally`): the
 * hook this registers runs before a file-level `afterEach`, so a stop left to that one finds the
 * group already reported as live. The result is the `Bun.Subprocess` of `Bun.spawn`, with the same
 * pipes, `kill`, `exited` and `pid`.
 * Without an explicit environment, snapshot the current test realm: isolated Bun workers keep
 * the initial process environment, which can otherwise bypass this test's scratch cache.
 */
export function spawnUnderTest<
  const In extends Bun.SpawnOptions.Writable = 'ignore',
  const Out extends Bun.SpawnOptions.Readable = 'pipe',
  const Err extends Bun.SpawnOptions.Readable = 'inherit',
>(
  argv: string[],
  options: Bun.SpawnOptions.SpawnOptions<In, Out, Err> = {},
): Bun.Subprocess<In, Out, Err> {
  const ownGroup = options.detached !== false;
  const child = Bun.spawn(argv, {
    ...options,
    env: options.env ?? { ...Bun.env },
    detached: ownGroup,
  });
  underTest.add({ pid: child.pid, argv: [...argv], ownGroup });
  installHooks();
  return child;
}

/**
 * Stop the group of a process `spawnUnderTest` started (TERM, then KILL) and wait for every
 * member to be gone. A test that ends a long-lived process on purpose says so with this, and the
 * end of the test then finds nothing alive. It does nothing for a group that is already gone.
 */
export async function stopProcessGroup(child: { readonly pid: number }): Promise<void> {
  for (const entry of [...underTest])
    if (entry.pid === child.pid) {
      await stopEntry(entry);
      underTest.delete(entry);
    }
}
