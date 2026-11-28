import { describeFailure } from '../../terminal/failure-text.ts';
import { describeNodeCliUsage, NodeCliUsageError } from '../release/cli-arguments.ts';

export interface NodeCommandOutput {
  write?: (text: string) => void;
  writeError?: (text: string) => void;
}

/**
 * A node command's answer: the code it returns, or, for a command line it cannot take, its usage
 * and the refusal's code, 2 unless the command names another (`--help` prints the usage with code
 * 0). Any other failure is the caller's to say.
 */
export async function answerNodeCommand(
  command: string,
  run: () => Promise<unknown>,
  output: NodeCommandOutput = {},
): Promise<number> {
  try {
    const result = await run();
    return typeof result === 'number' ? result : 0;
  } catch (error) {
    if (!(error instanceof NodeCliUsageError)) throw error;
    const usage = error.allowed
      ? describeNodeCliUsage(
          error.subcommand ? `${command} ${error.subcommand}` : command,
          error.allowed,
        )
      : `${command} --help prints its usage`;
    if (error.help) {
      (output.write ?? ((text) => process.stdout.write(text)))(
        `${error.allowed ? usage : error.message}\n`,
      );
      return 0;
    }
    (output.writeError ?? ((text) => process.stderr.write(text)))(
      `${command}: ${error.message}\n${usage}\n`,
    );
    return error.exitCode;
  }
}

/**
 * Flush buffered stdout and stderr writes before an explicit `process.exit`, bounded in time
 * and tolerant of a closed pipe (`EPIPE` or destroyed stream) so shutdown never hangs or crashes.
 */
export async function flushNodeProcessStreams(timeoutMs = 1_000): Promise<void> {
  const flushStream = (stream: NodeJS.WriteStream) =>
    new Promise<void>((resolve) => {
      if (stream.destroyed || !stream.writable) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        stream.off('error', finish);
        stream.off('close', finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      stream.once('error', finish);
      stream.once('close', finish);
      try {
        stream.write('', finish);
      } catch {
        // tolerates: a closed or broken stdout/stderr pipe during final process exit.
        finish();
      }
    });
  await Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
}

/**
 * A node command run as a process, by the node's executable or from its own file: its answer is the
 * exit code, and any other failure is one line with its causes and code 1. The stack is printed
 * only with `DEVKIT_DEBUG=1`. `exit` ends the process at once, for a command whose handles
 * would otherwise keep it alive.
 */
export async function runNodeCommandMain(
  command: string,
  run: () => Promise<unknown>,
  options: { exit?: boolean } = {},
): Promise<void> {
  try {
    process.exitCode = await answerNodeCommand(command, run);
  } catch (error) {
    if (Bun.env.DEVKIT_DEBUG === '1') throw error;
    process.stderr.write(`${command}: ${describeFailure(error)}\n`);
    process.exitCode = 1;
  }
  if (options.exit) {
    /* What was written reaches a pipe before the process ends. */
    await flushNodeProcessStreams();
    process.exit(process.exitCode ?? 0);
  }
}
