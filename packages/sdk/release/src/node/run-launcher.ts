import { TerminalCommandSignal } from '../../../src/terminal-command.ts';

/*
 * In a scope a sharded run starts DevKit once more, and the shards are the children of that second
 * process. A `SIGKILL` of the first one runs no handler, so the second one asks who its parent is.
 */

/** The process id of the DevKit that opened the scope, told only to the one it started in it. */
export const RUN_LAUNCHER_ENVIRONMENT = 'DEVKIT_RUN_LAUNCHER_PID';

const LOOK_EVERY_MS = 1_000;

/**
 * Run `action` with a signal that aborts when the launcher named in `environment` is gone. The
 * kernel gives an orphan another parent, so the answer needs no second look at a process id that
 * another program may have by now. Without a launcher in `environment` nothing is watched.
 */
export async function withRunLauncher<T>(
  environment: Readonly<Record<string, string | undefined>>,
  action: (signal: AbortSignal | undefined) => Promise<T>,
  parent: () => number = () => process.ppid,
): Promise<T> {
  const launcher = environment[RUN_LAUNCHER_ENVIRONMENT];
  if (launcher === undefined) return await action(undefined);
  const lost = new AbortController();
  const look = () => {
    if (String(parent()) !== launcher && !lost.signal.aborted)
      lost.abort(new TerminalCommandSignal('SIGTERM'));
  };
  look();
  const timer = setInterval(look, LOOK_EVERY_MS);
  try {
    return await action(lost.signal);
  } finally {
    clearInterval(timer);
  }
}
