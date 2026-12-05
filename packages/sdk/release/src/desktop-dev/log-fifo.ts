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
import { errnoCodeOf } from '../../../src/os-errno.ts';
import { DesktopDevError } from './errors.ts';

const MKFIFO_TIMEOUT_MS = 10_000;
const MKFIFO_MAX_OUTPUT_BYTES = 64 * 1024;
const WAKE_BYTE = new Uint8Array([0]);
const DEFAULT_DRAIN_QUIET_MS = 50;
const DEFAULT_DRAIN_MAX_MS = 200;
const CLOEXEC_FLAG =
  'O_CLOEXEC' in constants && typeof constants.O_CLOEXEC === 'number'
    ? constants.O_CLOEXEC
    : 0;

export interface DrainLogFifoOptions {
  readonly quietMs?: number;
  readonly maxMs?: number;
}

export interface LogFifoHandle {
  readonly path: string;
  stop(): void;
  drainAndStop(options?: DrainLogFifoOptions): Promise<void>;
}

/**
 * Non-blocking write-only handle to a desktop-dev native log FIFO.
 * Opening with `O_WRONLY | O_NONBLOCK` proves a reader (the owner) is alive at open time without
 * ever holding the read side open, and guarantees writes fail fast with `EPIPE`/`EAGAIN` instead
 * of blocking if the reader exits.
 */
export interface LogFifoWriter {
  readonly path: string;
  writeLine(line: string): boolean;
  assertReaderAlive(): Promise<void>;
  close(): void;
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
  let fd: number | null = null;
  let stream: ReadStream;
  try {
    fd = openSync(file, constants.O_RDWR | CLOEXEC_FLAG);
    stream = createReadStream(file, { fd, autoClose: true });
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
  let streamClosed = false;
  let drainPromise: Promise<void> | null = null;
  let onDrainActivity: (() => void) | null = null;
  let onDrainTerminate: (() => void) | null = null;
  stream.on('data', (chunk) => {
    if (stopped) return;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
    onData(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    onDrainActivity?.();
  });
  stream.on('end', () => {
    if (!stopped) onEnd();
    onDrainTerminate?.();
  });
  stream.on('close', () => {
    streamClosed = true;
    onDrainTerminate?.();
  });
  stream.on('error', (error) => {
    // tolerates: report stream errors to onError or ignore cleanly without crashing EventEmitter.
    if (!stopped && options.onError) options.onError(error);
  });
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    onDrainActivity = null;
    const finishDrain = onDrainTerminate;
    onDrainTerminate = null;
    stream.removeAllListeners('data');
    stream.removeAllListeners('end');
    if (!streamClosed) {
      try {
        writeSync(openedFd, WAKE_BYTE);
      } catch {
        // tolerates: FIFO may already be closed or full when waking a blocked reader on stop.
      }
    }
    stream.destroy();
    finishDrain?.();
  };
  return {
    path: file,
    stop,
    drainAndStop(drainOptions: DrainLogFifoOptions = {}): Promise<void> {
      if (stopped || streamClosed) {
        stop();
        return Promise.resolve();
      }
      if (drainPromise !== null) return drainPromise;
      const maxMs = Math.max(0, drainOptions.maxMs ?? DEFAULT_DRAIN_MAX_MS);
      const quietMs = Math.min(
        maxMs,
        Math.max(0, drainOptions.quietMs ?? DEFAULT_DRAIN_QUIET_MS),
      );
      drainPromise = new Promise<void>((resolve) => {
        let settled = false;
        let quietTimer: ReturnType<typeof setTimeout> | null = null;
        let maxTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          if (quietTimer !== null) {
            clearTimeout(quietTimer);
            quietTimer = null;
          }
          if (maxTimer !== null) {
            clearTimeout(maxTimer);
            maxTimer = null;
          }
          onDrainActivity = null;
          onDrainTerminate = null;
          stop();
          resolve();
        };
        const armQuietTimer = (): void => {
          if (settled) return;
          if (quietTimer !== null) clearTimeout(quietTimer);
          quietTimer = setTimeout(finish, quietMs);
          quietTimer.unref();
        };
        onDrainActivity = armQuietTimer;
        onDrainTerminate = finish;
        maxTimer = setTimeout(finish, maxMs);
        maxTimer.unref();
        armQuietTimer();
      });
      return drainPromise;
    },
  };
}

function openFifoWriteOnlyFd(file: string): number {
  try {
    return openSync(file, constants.O_WRONLY | constants.O_NONBLOCK | CLOEXEC_FLAG);
  } catch (error) {
    if (errnoCodeOf(error) === 'ENXIO') {
      throw new DesktopDevError(
        'DEV_LOG_FIFO_NO_READER',
        `Log FIFO ${file} has no live reader (owner is not reading it)`,
        { cause: error },
      );
    }
    throw new DesktopDevError(
      'DEV_LOG_FIFO_FAILED',
      `Failed to open log FIFO ${file} for writing: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/**
 * Prove that a desktop-dev log FIFO currently has a live reader by probing with
 * `O_WRONLY | O_NONBLOCK` and closing immediately. Refuses with `DEV_LOG_FIFO_NO_READER` on `ENXIO`.
 */
export async function probeLogFifoReader(file: string): Promise<void> {
  const existing = await lstatOrNull(file);
  if (existing === null || !existing.isFIFO()) {
    throw new DesktopDevError(
      'DEV_LOG_FIFO_FAILED',
      `${file} is missing or is not a FIFO`,
    );
  }
  const probeFd = openFifoWriteOnlyFd(file);
  try {
    closeSync(probeFd);
  } catch {
    // tolerates: best-effort close of reader-liveness probe descriptor.
  }
}

/**
 * Open a desktop-dev log FIFO write-only and non-blocking (`O_WRONLY | O_NONBLOCK`).
 * Refuses with `DEV_LOG_FIFO_NO_READER` on `ENXIO` when no reader (owner) is listening so a
 * runner never launches an application into an orphaned FIFO.
 */
export async function openLogFifoWriter(file: string): Promise<LogFifoWriter> {
  const existing = await lstatOrNull(file);
  if (existing === null || !existing.isFIFO()) {
    throw new DesktopDevError(
      'DEV_LOG_FIFO_FAILED',
      `${file} is missing or is not a FIFO`,
    );
  }
  const fd = openFifoWriteOnlyFd(file);
  let closed = false;
  const closeOnce = (): void => {
    if (closed) return;
    closed = true;
    try {
      closeSync(fd);
    } catch {
      // tolerates: best-effort write-only FIFO descriptor close.
    }
  };
  return {
    path: file,
    writeLine(line: string): boolean {
      if (closed) return false;
      const payload = line.endsWith('\n') ? line : `${line}\n`;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          writeSync(fd, payload);
          return true;
        } catch (error) {
          const code = errnoCodeOf(error);
          if (code === 'EINTR' && attempt === 0) continue;
          if (code === 'EAGAIN' || code === 'EWOULDBLOCK') return false;
          closeOnce();
          return false;
        }
      }
      return false;
    },
    assertReaderAlive: () => probeLogFifoReader(file),
    close: closeOnce,
  };
}
