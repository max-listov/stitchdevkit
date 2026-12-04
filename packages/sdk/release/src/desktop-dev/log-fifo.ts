import {
  closeSync,
  constants,
  createReadStream,
  openSync,
  type ReadStream,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { DesktopDevError } from './errors.ts';

const MKFIFO_TIMEOUT_MS = 10_000;
const MKFIFO_MAX_OUTPUT_BYTES = 64 * 1024;
const WAKE_BYTE = new Uint8Array([0]);
const CLOSE_FALLBACK_MS = 50;

export interface LogFifoHandle {
  readonly path: string;
  stop(): void;
}

export interface OpenLogFifoOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly createFifo?: (fifoPath: string) => Promise<void>;
  readonly onError?: (error: Error) => void;
}

async function defaultCreateFifo(
  fifoPath: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  await mkdirExactMode(path.dirname(fifoPath), { mode: 0o700, recursive: true });
  const outcome = await runFiniteCommand({
    argv: ['mkfifo', '-m', '600', fifoPath],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: MKFIFO_MAX_OUTPUT_BYTES } },
    timeoutMs: MKFIFO_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0) {
    const stderr = commandText(outcome, 'stderr', { trim: true, invalid: 'replace' });
    throw new DesktopDevError(
      'DEV_LOG_FIFO_FAILED',
      `mkfifo failed (exit ${outcome.exitCode ?? outcome.signal}): ${stderr}`,
    );
  }
}

/**
 * Open a read-write FIFO used to merge a desktop bundle's stdout/stderr into the owner log.
 * Opening read-write prevents EOF between app restarts and prevents writers from blocking.
 * On `stop()`, destroying the stream and writing a single wake byte unblocks any in-flight
 * `read(2)` on both Linux and macOS so the descriptor closes cleanly and never pins the event loop.
 */
export async function openLogFifo(
  file: string,
  onData: (bytes: Uint8Array) => void,
  onEnd: () => void,
  options: OpenLogFifoOptions = {},
): Promise<LogFifoHandle> {
  const existing = await lstatOrNull(file);
  if (existing === null) {
    if (options.createFifo) await options.createFifo(file);
    else await defaultCreateFifo(file, options.env);
  } else if (!existing.isFIFO()) {
    throw new DesktopDevError('DEV_LOG_FIFO_FAILED', `${file} exists and is not a FIFO`);
  }
  const cloexec =
    'O_CLOEXEC' in constants && typeof constants.O_CLOEXEC === 'number'
      ? constants.O_CLOEXEC
      : 0;
  let fd: number | null = null;
  let stream: ReadStream;
  try {
    fd = openSync(file, constants.O_RDWR | cloexec);
    stream = createReadStream(file, { fd, autoClose: false });
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // tolerates: best-effort fd cleanup after FIFO stream initialization failure.
      }
    }
    throw new DesktopDevError(
      'DEV_LOG_FIFO_FAILED',
      `Failed to open log FIFO ${file}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const openedFd = fd;
  let stopped = false;
  let fdClosed = false;
  const closeFdOnce = (): void => {
    if (fdClosed) return;
    fdClosed = true;
    try {
      closeSync(openedFd);
    } catch {
      // tolerates: descriptor may already be closed when stream close races the fallback timer.
    }
  };
  stream.on('data', (chunk) => {
    if (stopped) return;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
    onData(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  });
  stream.on('end', () => {
    if (!stopped) onEnd();
  });
  stream.on('close', closeFdOnce);
  stream.on('error', (error) => {
    // tolerates: report stream errors to onError or ignore cleanly without crashing EventEmitter.
    if (!stopped && options.onError) options.onError(error);
  });
  return {
    path: file,
    stop() {
      if (stopped) return;
      stopped = true;
      stream.removeAllListeners('data');
      stream.removeAllListeners('end');
      stream.destroy();
      try {
        writeSync(openedFd, WAKE_BYTE);
      } catch {
        // tolerates: FIFO may already be closed or full when waking a blocked reader on stop.
      }
      if (!fdClosed) {
        const timer = setTimeout(closeFdOnce, CLOSE_FALLBACK_MS);
        timer.unref();
      }
    },
  };
}
