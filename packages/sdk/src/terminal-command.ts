import {
  type CallerGroupStopPolicy,
  type CommandEnvironment,
  type CommandSpec,
  runFiniteCommand,
  signalExitStatus,
} from './command.ts';

interface TerminalCommand {
  readonly argv: CommandSpec['argv'];
  readonly cwd?: string;
  readonly environment: CommandEnvironment;
  /** The caller's own end of the command, for a caller that must stop it (a watchdog); optional. */
  readonly signal?: AbortSignal;
  /** How the leader is stopped on abort; `killOn` there ends it with KILL at once. */
  readonly stop?: CallerGroupStopPolicy;
}

export class TerminalCommandSignal extends Error {
  constructor(readonly signal: NodeJS.Signals) {
    super('terminal-command-caller-terminated');
    this.name = 'TerminalCommandSignal';
  }
}

/**
 * A command that uses the operator's terminal itself: its stdin, stdout and stderr are this
 * process's (a TTY stays a TTY, nothing is buffered here) and it stays in this process's
 * group, so a Ctrl-C at the terminal reaches it. No deadline applies, because the command's
 * owner decides how long it runs; what ends it early is a SIGTERM or SIGHUP to this process
 * (its leader is stopped, since a group signal would reach the caller) or the caller's own
 * `signal`. SIGINT is not handled here: the terminal delivers it to the command, and this
 * process ends on it as it does without a runner. The answer is the command's exit status,
 * `128 + signal` for a command a signal ended, as a shell reports it. If the runner receives
 * the signal, it stops the leader and rejects with the received signal.
 */
export async function runTerminalCommand(command: TerminalCommand): Promise<number> {
  const ending = new AbortController();
  const end = (signal: NodeJS.Signals) => ending.abort(new TerminalCommandSignal(signal));
  process.on('SIGTERM', end);
  process.on('SIGHUP', end);
  try {
    const outcome = await runFiniteCommand({
      argv: command.argv,
      ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
      environment: command.environment,
      group: 'caller',
      output: 'inherit',
      signal:
        command.signal === undefined
          ? ending.signal
          : AbortSignal.any([command.signal, ending.signal]),
      ...(command.stop === undefined ? {} : { stop: command.stop }),
    });
    return outcome.exitCode ?? signalExitStatus(outcome.signal);
  } finally {
    process.off('SIGTERM', end);
    process.off('SIGHUP', end);
  }
}
