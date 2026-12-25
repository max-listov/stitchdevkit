import { randomUUID } from 'node:crypto';
import { rename, unlink } from 'node:fs/promises';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import type { LockfileWatcher } from './lockfile-watch.ts';
import type { LogFifoHandle } from './log-fifo.ts';
import { createLogFramer, type DevLogWriter, type LogFramer } from './log-writer.ts';
import { endProcessGroup } from './process-group.ts';

export type OwnerSignalHandler = readonly [NodeJS.Signals, () => void];

interface OwnerInitCleanup {
  readonly shutdownAbort: AbortController;
  readonly lockfileWatcher: LockfileWatcher | null;
  readonly signalHandlers: readonly OwnerSignalHandler[];
  readonly signalsInstalled: boolean;
  readonly childPid: number | undefined;
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
  readonly groupFile: string;
  readonly groupFileWritten: boolean;
  readonly fifoSink: LogFifoHandle | null;
  readonly framers: readonly LogFramer[];
  readonly markClosed: () => void;
  readonly writer: DevLogWriter;
}

export async function writeGroupRecordAtomic(
  groupFile: string,
  pid: number,
): Promise<void> {
  const tmpGroupFile = `${groupFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFileExactMode(
      tmpGroupFile,
      `${JSON.stringify({ owner: process.pid, pid })}\n`,
      { mode: 0o600, flag: 'wx' },
    );
    await rename(tmpGroupFile, groupFile);
  } catch (error) {
    // tolerates: remove orphaned temporary group record if atomic rename fails.
    await unlink(tmpGroupFile).catch(() => undefined);
    throw error;
  }
}

export function attachLogPipe(
  stream: NodeJS.ReadableStream | null,
  writer: DevLogWriter,
  framers: LogFramer[],
  isClosed: () => boolean,
): void {
  if (!stream) return;
  const framer = createLogFramer(writer);
  framers.push(framer);
  stream.on('data', (chunk: Buffer | string) => {
    if (isClosed()) return;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    framer.push(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  });
  stream.on('end', () => {
    if (!isClosed()) framer.close();
  });
}

export async function drainLogResources(
  fifoSink: LogFifoHandle | null,
  framers: readonly LogFramer[],
  markClosed: () => void,
  writer: DevLogWriter,
): Promise<void> {
  if (fifoSink !== null) {
    try {
      await fifoSink.drainAndStop();
    } catch {
      // tolerates: FIFO drain error during shutdown must not block remaining teardown.
    }
  }
  closeLogResources(null, framers, markClosed, writer);
}

function closeLogResources(
  fifoSink: LogFifoHandle | null,
  framers: readonly LogFramer[],
  markClosed: () => void,
  writer: DevLogWriter,
): void {
  if (fifoSink !== null) {
    try {
      fifoSink.stop();
    } catch {
      // tolerates: FIFO listener teardown error during cleanup must not block remaining teardown.
    }
  }
  for (const framer of framers) {
    try {
      framer.close();
    } catch {
      // tolerates: framer flush error during cleanup must not block writer close.
    }
  }
  markClosed();
  try {
    writer.close();
  } catch {
    // tolerates: log writer close error during cleanup must not block shutdown or rollback.
  }
}

export function removeOwnerSignalHandlers(handlers: readonly OwnerSignalHandler[]): void {
  for (const [signal, listener] of handlers) process.off(signal, listener);
}

export async function rollbackOwnerInit(state: OwnerInitCleanup): Promise<void> {
  state.shutdownAbort.abort();
  if (state.lockfileWatcher !== null) {
    try {
      state.lockfileWatcher.stop();
    } catch {
      // tolerates: best-effort lockfile watcher teardown during init rollback.
    }
  }
  if (state.signalsInstalled) removeOwnerSignalHandlers(state.signalHandlers);
  const ended =
    state.childPid === undefined ||
    // tolerates: a process table that cannot be read; the group keeps its record for the next owner.
    (await endProcessGroup(state.childPid, state.env ? { env: state.env } : {}).catch(
      () => false,
    ));
  /* A group that did not end keeps its record: the next owner retires it by that. */
  if (state.groupFileWritten && ended) {
    // tolerates: best-effort group file removal during init rollback.
    await unlink(state.groupFile).catch(() => undefined);
  }
  closeLogResources(state.fifoSink, state.framers, state.markClosed, state.writer);
}
