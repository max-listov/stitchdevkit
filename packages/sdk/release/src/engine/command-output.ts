import { AsyncLocalStorage } from 'node:async_hooks';
import { write as writeToDescriptor } from 'node:fs';

const OPERATOR_STANDARD_OUTPUT = 1;
const OPERATOR_STANDARD_ERROR = 2;

const diagnosticCommandOutput = new AsyncLocalStorage<boolean>();

/** Machine protocols reserve stdout for their terminal DTO, including recovery. */
export function withDiagnosticCommandOutput<T>(action: () => Promise<T>): Promise<T> {
  return diagnosticCommandOutput.run(true, action);
}

export function operatorCommandDescriptor(channel: 'stdout' | 'stderr'): number {
  return channel === 'stderr' || diagnosticCommandOutput.getStore()
    ? OPERATOR_STANDARD_ERROR
    : OPERATOR_STANDARD_OUTPUT;
}

/** A line for the operator, beside a machine answer rather than in it when one is being made. */
export function operatorLine(line: string): void {
  if (diagnosticCommandOutput.getStore()) console.error(line);
  else console.log(line);
}

/**
 * Forward bytes to an operator descriptor without building a stream over it.
 *
 * `process.stdout` is not a descriptor: it is a `WriteStream` Bun builds lazily
 * the first time the property is read, and building it mutates process-wide
 * state. Measured on Bun 1.3.14 with stdout on a pipe, the first
 * `process.stdout.write` performs `fcntl(1, F_DUPFD_CLOEXEC)`,
 * `fcntl(F_SETFL, O_WRONLY|O_NONBLOCK)` on the shared open file description and
 * `epoll_ctl(EPOLL_CTL_ADD, …, EPOLLOUT|EPOLLONESHOT)` on the dup, and then
 * writes to the dup. This helper performs `write(1, …)` and nothing else — no
 * dup, no epoll registration, no flag change any other holder of that
 * descriptor can observe. Forwarding a child's output is a reason to write
 * bytes and no reason at all to own that machinery.
 *
 * `Bun.write(Bun.stdout, chunk)` also writes the descriptor directly, and is
 * not used here: its own short-write loop stops at the first `EAGAIN`. If
 * anything else in the process has built the Node stream, the descriptor is
 * already non-blocking, and a burst larger than the pipe buffer stops mid-write
 * and never resumes — measured on a drained pipe, 219264 of 4194304 bytes
 * delivered and the promise never settled.
 *
 * The loop is load-bearing twice over. A pipe accepts at most its buffer per
 * call, so any chunk past 64KiB returns short and the remainder has to be
 * re-offered from the new offset; and `EAGAIN` is a retry rather than a
 * failure, which keeps this path correct in a process that does hold the stream
 * elsewhere.
 */
export function writeOperatorDescriptor(
  descriptor: number,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let offset = 0;
    let settled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      if (retry !== undefined) clearTimeout(retry);
      signal?.removeEventListener('abort', abort);
      if (error !== undefined) reject(error);
      else resolve();
    };
    const abort = () => finish(signal?.reason);
    const advance = (): void => {
      if (settled) return;
      if (offset >= bytes.byteLength) {
        finish();
        return;
      }
      writeToDescriptor(
        descriptor,
        bytes,
        offset,
        bytes.byteLength - offset,
        (error, written) => {
          if (settled) return;
          if (error) {
            if (error.code === 'EAGAIN') retry = setTimeout(advance, 1);
            else finish(error);
            return;
          }
          if (written <= 0) {
            finish(new Error(`Terminal write made no progress on fd ${descriptor}`));
            return;
          }
          offset += written;
          advance();
        },
      );
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else advance();
  });
}
