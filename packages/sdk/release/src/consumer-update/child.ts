import { ambientEnvironmentWithoutInspector } from '../../../src/command.ts';
import { runFiniteCommand, signalExitStatus } from '../../../src/index.ts';
import { ConsumerUpdateWorkerRefusal } from './worker-refusal.ts';

const MAX_WORKER_OUTPUT_BYTES = 1_048_576;

/** One channel of the worker: the first megabyte is kept, the rest is counted and dropped. */
function workerChannel() {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let oversized = false;
  return {
    write(chunk: Uint8Array) {
      bytes += chunk.byteLength;
      if (bytes > MAX_WORKER_OUTPUT_BYTES) oversized = true;
      else chunks.push(chunk);
    },
    read(): { text: string; oversized: boolean; failure: string | null } {
      try {
        return {
          text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
          oversized,
          failure: null,
        };
      } catch (error) {
        return {
          text: '',
          oversized,
          failure: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}

/** How long an aborted preview worker gets to leave on TERM before its group is killed. */
const PREVIEW_STOP_GRACE_MS = 2_000;

/**
 * The worker owns critical settlement; its parent never applies a kill timeout.
 *
 * Only a preview (`--check`) is cancellable by killing: it settles nothing, so
 * its caller passes a `signal` and the worker's whole process group is stopped
 * on abort. An applying worker is cancelled through the lease instead and gets
 * no signal here: its deadline is a signal that never fires. The run result
 * reports the worker's pid, which the runner hands over once the leader exists,
 * so the child resolves after that point.
 *
 * `exited` is the worker's exit status, read when the leader settles and before
 * its output pipes drain, or after the stop when an abort stopped the worker; a signal
 * death is `128 + signal`. It is `null` only when no exit of the worker was observed.
 */
export async function startConsumerUpdateChild(input: {
  argv: string[];
  cwd: string;
  signal?: AbortSignal;
}) {
  const [executable, ...args] = input.argv;
  if (!executable) throw new ConsumerUpdateWorkerRefusal('argv-empty');
  const started = Promise.withResolvers<number>();
  const settled = Promise.withResolvers<number | null>();
  const stdout = workerChannel();
  const stderr = workerChannel();
  const noDeadline = new AbortController();
  const finished = runFiniteCommand({
    argv: [executable, ...args],
    cwd: input.cwd,
    environment: ambientEnvironmentWithoutInspector(),
    // What an applying worker started is released by its lease; the parent does not judge it.
    descendants: {
      leave: 'the worker owns settlement and its lease releases what it started',
    },
    output: {
      stream: (bytes, channel) => (channel === 'stdout' ? stdout : stderr).write(bytes),
    },
    signal: input.signal ?? noDeadline.signal,
    stop: { target: 'group', graceMs: PREVIEW_STOP_GRACE_MS },
    onLeaderStarted: ({ pid }) => started.resolve(pid),
    onLeaderSettled: (event) =>
      settled.resolve(
        event.kind === 'error'
          ? null
          : (event.exitCode ?? signalExitStatus(event.signal)),
      ),
  }).then(
    () => null,
    (error: unknown) => error,
  );
  void finished.then((error) => {
    started.reject(error ?? new ConsumerUpdateWorkerRefusal('never-started'));
    settled.resolve(null);
  });
  const pid = await started.promise;
  const output = finished.then((error) => {
    const out = stdout.read();
    const err = stderr.read();
    const stopped = error !== null && input.signal?.aborted === true;
    return {
      stdout: out.text,
      stderr: err.text,
      oversized: out.oversized || err.oversized,
      failure:
        out.failure ??
        err.failure ??
        (error === null || stopped
          ? null
          : error instanceof Error
            ? error.message
            : String(error)),
    };
  });
  return { pid, exited: settled.promise, output };
}
export type ConsumerUpdateChild = Awaited<ReturnType<typeof startConsumerUpdateChild>>;
