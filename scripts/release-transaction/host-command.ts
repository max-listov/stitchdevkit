import path from 'node:path';
import { runFiniteCommand } from 'stitchdevkit';
import { durableFiles } from '../../packages/sdk/src/durable-file.ts';
import type { ReleaseOwnerProfile } from './contract.ts';
import { combinedOutputTail, createRedactedTail, MAX_RELEASE_LOG_BYTES } from './io.ts';

/** A host command of the transaction (git, chown, an archive) is a matter of seconds to minutes. */
export const HOST_COMMAND_TIMEOUT_MS = 10 * 60_000;
/** The gates and the pack run the whole suite; the ceiling bounds a hung gate, not a slow one. */
export const GATE_COMMAND_TIMEOUT_MS = 4 * 60 * 60_000;

export interface HostCommandInput {
  argv: string[];
  cwd: string;
  timeoutMs: number;
  /** Where the combined output tail is kept, written whether or not the command succeeded. */
  logFile?: string;
  /** Run as this account instead of as the transaction's owner. */
  user?: string;
  /** A scope the whole command runs in, opened here where root can open it. */
  wrapper?: readonly string[];
  /** Bytes the command reads on its standard input. */
  stdin?: string;
  /**
   * Variables a command run as another account receives beside the fixed ones: it starts from an
   * empty environment, so a fact it must know (the run place it is inside) is handed to it by name.
   */
  environment?: Readonly<Record<string, string>>;
  /** Cancels the command before the controller unwinds its scope and restores stands. */
  signal?: AbortSignal;
}

/**
 * The one door every subprocess of the transaction goes through. It resolves to the
 * trimmed standard output and refuses with the redacted tail of the output when the
 * command does not exit zero. A test supplies its own and sees every command the
 * transaction would have run, in order.
 */
export type HostCommand = (input: HostCommandInput) => Promise<string>;

export const runHostCommand: HostCommand = async (input) => {
  const argv = input.user
    ? [
        ...(input.wrapper ?? []),
        'runuser',
        '-u',
        input.user,
        '--',
        'env',
        '-i',
        'PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
        `HOME=${path.join(path.dirname(input.cwd), 'gate-home')}`,
        'DEVKIT_GATE_SKIP_FRESHNESS_RECEIPT=1',
        ...Object.entries(input.environment ?? {}).map(
          ([name, value]) => `${name}=${value}`,
        ),
        ...input.argv,
      ]
    : input.argv;
  const [executable, ...args] = argv;
  if (!executable) throw new Error('A transaction command names an executable');
  if (input.environment && !input.user)
    throw new Error(
      'A transaction command hands variables only to a command it runs as an account',
    );
  const tails = { stdout: createRedactedTail(), stderr: createRedactedTail() };
  let outcome: Awaited<ReturnType<typeof runFiniteCommand>> | undefined;
  let failure: unknown;
  try {
    outcome = await runFiniteCommand({
      argv: [executable, ...args],
      cwd: input.cwd,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      ...(input.stdin === undefined
        ? {}
        : { stdin: new TextEncoder().encode(input.stdin) }),
      output: { stream: (bytes, channel) => tails[channel].write(bytes) },
      timeoutMs: input.timeoutMs,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } catch (error) {
    failure = error;
  }
  // The log is replaced however the command ended, so a file of another run never reads as this one.
  const stdout = tails.stdout.finish();
  const stderr = tails.stderr.finish();
  const combined = combinedOutputTail(stdout, stderr, MAX_RELEASE_LOG_BYTES);
  let writeFailure: unknown;
  if (input.logFile) {
    try {
      await durableFiles.replace(combined, input.logFile);
    } catch (error) {
      writeFailure = error;
    }
  }
  const name = input.argv[0];
  if (outcome === undefined) {
    if (writeFailure === undefined) throw failure;
    throw new AggregateError(
      [failure, writeFailure],
      `${name} failed and its log was not saved: ${input.logFile}`,
    );
  }
  if (outcome.exitCode !== 0) {
    const commandFailure = new Error(
      `${name} ${outcome.exitCode === null ? `terminated by ${outcome.signal}` : `exited ${outcome.exitCode}`}: ${combined.slice(-2000)}`,
    );
    if (writeFailure !== undefined)
      throw new AggregateError(
        [commandFailure, writeFailure],
        `${commandFailure.message}; its log was not saved: ${input.logFile}`,
      );
    throw commandFailure;
  }
  if (writeFailure !== undefined)
    throw new Error(`${name} ran but its log was not saved: ${input.logFile}`, {
      cause: writeFailure,
    });
  return stdout.trim();
};

/**
 * The commands of one transaction, by who runs them. The gate account is the only
 * place a command leaves root, and `handToGateUser` is the only way a directory
 * becomes writable by it, so the account never appears as a literal at a call site.
 */
export interface TransactionShell {
  /** A bounded host command as the transaction's owner. */
  root(argv: string[], cwd: string): Promise<string>;
  /** A bounded host command as the unprivileged gate account. */
  gateUser(argv: string[], cwd: string): Promise<string>;
  /** Give the gate account ownership of a directory and everything below it. */
  handToGateUser(directory: string): Promise<void>;
}

export function createTransactionShell(
  host: HostCommand,
  profile: Pick<ReleaseOwnerProfile, 'gateUser' | 'repositoryRoot'>,
): TransactionShell {
  return {
    root: (argv, cwd) => host({ argv, cwd, timeoutMs: HOST_COMMAND_TIMEOUT_MS }),
    gateUser: (argv, cwd) =>
      host({ argv, cwd, timeoutMs: HOST_COMMAND_TIMEOUT_MS, user: profile.gateUser }),
    handToGateUser: async (directory) => {
      await host({
        argv: ['chown', '-R', `${profile.gateUser}:${profile.gateUser}`, directory],
        cwd: profile.repositoryRoot,
        timeoutMs: HOST_COMMAND_TIMEOUT_MS,
      });
    },
  };
}
