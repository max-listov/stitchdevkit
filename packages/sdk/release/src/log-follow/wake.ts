import { runFiniteCommand } from '../../../src/command.ts';
import { createPathWatch } from '../../../src/path-watch.ts';
import type { LogOutputCommand, LogSource } from './source.ts';

export interface LogWake {
  /** Resolves when the source changed since the last call, at once when it already has. */
  next(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Be woken when a log gains something, and by nothing else: no timer, no read of the log.
 *
 * A command is started from `sinceMs`, the moment before the page already read, so an entry written
 * while the command was starting is reported by it. A file watch has no past, so the first `next`
 * after one is set resolves at once and the reader reads once more.
 *
 * A command that ends by itself with success has nothing more to say for now (a stopped container);
 * it is started again when another part of the source reports. One that fails ends the wake.
 */
export async function openLogWake(
  source: LogSource,
  sinceMs: number,
  command: typeof runFiniteCommand = runFiniteCommand,
): Promise<LogWake> {
  const stopped = new AbortController();
  const running = new Map<LogOutputCommand, Promise<void>>();
  let pending = source.files.length > 0;
  let failure: Error | null = null;
  let waiting: (() => void) | null = null;
  const settle = () => {
    waiting?.();
    waiting = null;
  };
  const wake = () => {
    pending = true;
    settle();
  };
  const fail = (error: unknown) => {
    if (stopped.signal.aborted) return;
    failure ??= error instanceof Error ? error : new Error(String(error));
    settle();
  };
  const start = (output: LogOutputCommand, fromMs: number) => {
    const argv = output.argv(Math.max(0, Math.floor(fromMs / 1_000) - 1));
    const run = command({
      argv: [...argv],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      signal: stopped.signal,
      output: {
        stream: (_bytes, channel) => {
          if (output.channel !== undefined && output.channel !== channel) return;
          startEnded(output);
          wake();
        },
      },
    }).then((ended) => {
      running.delete(output);
      if (stopped.signal.aborted) return;
      if (ended.exitCode === 0) wake();
      else
        fail(
          new Error(
            `log-follow-command-failed: ${argv[0]} ended with ${ended.exitCode ?? ended.signal}`,
          ),
        );
    }, fail);
    running.set(output, run);
  };
  const startEnded = (reporting: LogOutputCommand) => {
    for (const output of source.commands)
      if (output !== reporting && !running.has(output)) start(output, Date.now());
  };
  const watched = source.files.map((path) => ({ path }));
  const watch = watched.length > 0 ? createPathWatch(wake) : null;
  void watch?.failed.then(fail);
  await watch?.update(watched);
  for (const output of source.commands) start(output, sinceMs);
  return {
    async next() {
      if (!pending && failure === null)
        await new Promise<void>((resolve) => {
          waiting = resolve;
        });
      if (failure !== null) throw failure;
      pending = false;
      /* A directory that came or went since is watched from here on. */
      await watch?.update(watched);
    },
    async close() {
      stopped.abort();
      watch?.close();
      settle();
      await Promise.allSettled(running.values());
    },
  };
}
