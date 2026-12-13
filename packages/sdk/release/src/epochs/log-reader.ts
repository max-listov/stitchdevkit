import { constants } from 'node:fs';
import { type FileHandle, lstat, open } from 'node:fs/promises';
import { pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';

/** Why a read stopped before the end of its input. */
export type StopReason = 'byte-budget' | 'time-budget' | 'aborted';

type LogFailureCode = 'file-unreadable' | 'file-unsupported' | 'file-not-safe';

/** One file that cannot be read, with the system's own error kept as the cause. */
export class LogFileError extends Error {
  constructor(
    readonly code: LogFailureCode,
    readonly file: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${file}`, options);
    this.name = 'LogFileError';
  }
}

export interface ReadableLogFile {
  path: string;
  mtimeMs: number;
  compression: 'none' | 'gzip';
}

interface ReadableLogInventory {
  /** Readable files, oldest first, so the rotations replay in the order they were written. */
  files: ReadableLogFile[];
  /** Files untouched since before the epoch began: nothing in them can belong to it. */
  skippedBeforeEpoch: number;
  failures: LogFileError[];
}

/** A record: one log line plus the first indented line after it (a stack trace's top frame). */
export interface LogRecord {
  text: string;
  frame: string | undefined;
}

/** What one source's read measured; the reader updates it as it goes. */
export interface ReadTally {
  bytes: number;
  oversizedLines: number;
  stoppedBy: StopReason | undefined;
}

export function newReadTally(): ReadTally {
  return { bytes: 0, oversizedLines: 0, stoppedBy: undefined };
}

/** Limits one run puts on a source's read: its decompressed bytes, the shared clock, a signal. */
export class ReadBudget {
  readonly #deadline: number;

  constructor(
    readonly maxBytes: number,
    maxMillis: number,
    readonly maxLineBytes: number,
    readonly signal: AbortSignal | undefined,
  ) {
    this.#deadline = performance.now() + maxMillis;
  }

  check(bytesRead: number): StopReason | undefined {
    if (this.signal?.aborted) return 'aborted';
    if (performance.now() > this.#deadline) return 'time-budget';
    if (bytesRead >= this.maxBytes) return 'byte-budget';
    return undefined;
  }

  remainingMs(): number {
    return this.#deadline - performance.now();
  }
}

const NEWLINE = 0x0a;
const UNSUPPORTED_COMPRESSION = /\.(?:zst|bz2|xz|zip|lz4|7z)$/;
const GZIP = /\.gz$/;
export const CONTINUATION = /^[ \t]+\S/;

function failureCodeOf(cause: unknown): LogFailureCode {
  // ELOOP is what O_NOFOLLOW answers for a symlink.
  const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
  return code === 'ELOOP' ? 'file-not-safe' : 'file-unreadable';
}

function compressionOf(file: string): ReadableLogFile['compression'] {
  if (UNSUPPORTED_COMPRESSION.test(file)) {
    throw new LogFileError('file-unsupported', file);
  }
  return GZIP.test(file) ? 'gzip' : 'none';
}

async function inspect(
  file: string,
  epochStartMs: number,
): Promise<ReadableLogFile | 'before-epoch'> {
  const compression = compressionOf(file);
  const info = await lstat(file).catch((cause: unknown) => {
    throw new LogFileError(failureCodeOf(cause), file, { cause });
  });
  if (!info.isFile()) throw new LogFileError('file-not-safe', file);
  if (info.mtimeMs < epochStartMs) return 'before-epoch';
  return { path: file, mtimeMs: info.mtimeMs, compression };
}

/** Orders the caller's files by mtime and sets aside those that predate the epoch. */
export async function inventoryLogFiles(
  paths: readonly string[],
  epochStartMs: number,
): Promise<ReadableLogInventory> {
  const inventory: ReadableLogInventory = {
    files: [],
    skippedBeforeEpoch: 0,
    failures: [],
  };
  for (const file of paths) {
    try {
      const inspected = await inspect(file, epochStartMs);
      if (inspected === 'before-epoch') inventory.skippedBeforeEpoch += 1;
      else inventory.files.push(inspected);
    } catch (error) {
      if (!(error instanceof LogFileError)) throw error;
      inventory.failures.push(error);
    }
  }
  inventory.files.sort((left, right) => left.mtimeMs - right.mtimeMs);
  return inventory;
}

/** The handle is the authority: a path that was a file at `lstat` time may not be one now. */
async function openSafely(file: ReadableLogFile): Promise<FileHandle> {
  const handle = await open(
    file.path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((cause: unknown) => {
    throw new LogFileError(failureCodeOf(cause), file.path, { cause });
  });
  const info = await handle.stat();
  if (!info.isFile() || info.nlink !== 1) {
    await handle.close();
    throw new LogFileError('file-not-safe', file.path);
  }
  return handle;
}

/**
 * Cuts a byte stream into lines. A line longer than `maxBytes` is dropped whole, counted in
 * `tally.oversizedLines`, so one runaway line cannot take memory or a signature slot.
 */
export class LineSplitter {
  #parts: Buffer[] = [];
  #size = 0;
  #discarding = false;

  constructor(
    private readonly maxBytes: number,
    private readonly tally: ReadTally,
  ) {}

  push(chunk: Buffer): string[] {
    const lines: string[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(NEWLINE, start);
      this.#append(chunk.subarray(start, newline === -1 ? chunk.length : newline));
      if (newline === -1) break;
      const line = this.#finish();
      if (line !== undefined) lines.push(line);
      start = newline + 1;
    }
    return lines;
  }

  /** The last line of a file that does not end in a newline. */
  end(): string | undefined {
    return this.#size > 0 || this.#discarding ? this.#finish() : undefined;
  }

  #append(piece: Buffer): void {
    if (this.#discarding) return;
    if (this.#size + piece.length > this.maxBytes) {
      this.#discarding = true;
      this.#parts = [];
      this.#size = 0;
      this.tally.oversizedLines += 1;
      return;
    }
    this.#parts.push(piece);
    this.#size += piece.length;
  }

  #finish(): string | undefined {
    const dropped = this.#discarding;
    const text = Buffer.concat(this.#parts).toString('utf8');
    this.#parts = [];
    this.#size = 0;
    this.#discarding = false;
    return dropped ? undefined : text.replace(/\r$/, '');
  }
}

/** Joins an indented continuation line (a stack frame) to the record above it. */
class RecordAssembler {
  #pending: LogRecord | undefined;

  push(line: string): LogRecord | undefined {
    if (CONTINUATION.test(line)) {
      if (this.#pending && this.#pending.frame === undefined)
        this.#pending.frame = line.trim();
      return undefined;
    }
    if (line.trim() === '') return undefined;
    const finished = this.#pending;
    this.#pending = { text: line, frame: undefined };
    return finished;
  }

  flush(): LogRecord | undefined {
    const finished = this.#pending;
    this.#pending = undefined;
    return finished;
  }
}

const surfacedByIteration = (): void => undefined;

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  throw new TypeError('a log stream produced text where bytes were expected');
}

/**
 * Streams one file's records, raw or gzip, in constant memory. The budget is checked after
 * every chunk; when it runs out the generator ends and `tally.stoppedBy` says why, so a
 * partial read is never mistaken for a whole one. Failures are `LogFileError`s.
 */
export async function* readRecords(
  file: ReadableLogFile,
  budget: ReadBudget,
  tally: ReadTally,
): AsyncGenerator<LogRecord> {
  const handle = await openSafely(file);
  const raw = handle.createReadStream();
  const stream =
    file.compression === 'gzip'
      ? pipeline(raw, createGunzip(), surfacedByIteration)
      : raw;
  const splitter = new LineSplitter(budget.maxLineBytes, tally);
  const assembler = new RecordAssembler();
  try {
    for await (const chunk of stream) {
      const bytes = toBuffer(chunk);
      tally.bytes += bytes.length;
      for (const line of splitter.push(bytes)) {
        const record = assembler.push(line);
        if (record) yield record;
      }
      tally.stoppedBy = budget.check(tally.bytes);
      if (tally.stoppedBy) return;
    }
    const last = splitter.end();
    const afterLast = last === undefined ? undefined : assembler.push(last);
    if (afterLast) yield afterLast;
    const trailing = assembler.flush();
    if (trailing) yield trailing;
  } catch (cause) {
    if (cause instanceof LogFileError) throw cause;
    throw new LogFileError('file-unreadable', file.path, { cause });
  } finally {
    stream.destroy();
  }
}
