import {
  appendFileSync,
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { orNullWhenAbsentSync, readdirOrEmptySync } from '../../../src/fs-presence.ts';
import { ensurePrivateDirSync } from './restart-seal.ts';

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_RETENTION_DAYS = 14;
const MAX_PENDING_LINE_BYTES = 1_048_576;

export interface DevLogWriterOptions {
  readonly maxBytes?: number;
  readonly retentionDays?: number;
  readonly now?: () => Date;
}

/**
 * Rotating single-writer log file for a desktop-dev stack owner. Rotates daily or past `maxBytes`,
 * compresses closed segments beside the live file with mode `0o600`, and prunes only its own
 * archives past `retentionDays`.
 */
export class DevLogWriter {
  private fd: number;
  private bytes: number;
  private day: string;
  private serial = 0;
  private closed = false;

  constructor(
    private readonly file: string,
    private readonly options: DevLogWriterOptions = {},
  ) {
    ensurePrivateDirSync(path.dirname(file));
    this.fd = openSync(file, 'a', 0o600);
    fchmodSync(this.fd, 0o600);
    const existing = statSync(file);
    this.bytes = existing.size;
    this.day = existing.mtime.toISOString().slice(0, 10);
    this.prune();
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /** Remove only archives belonging to this log file whose mtime exceeds retention. */
  private prune(): void {
    const directory = path.dirname(this.file);
    const prefix = `${path.basename(this.file)}.`;
    const before =
      this.now().getTime() -
      (this.options.retentionDays ?? DEFAULT_RETENTION_DAYS) * 86_400_000;
    for (const name of readdirOrEmptySync(directory)) {
      if (
        !name.startsWith(prefix) ||
        !/^\d{8}T\d{9}Z-\d+\.gz$/u.test(name.slice(prefix.length))
      ) {
        continue;
      }
      const archivePath = path.join(directory, name);
      const metadata = orNullWhenAbsentSync(() => statSync(archivePath));
      if (metadata !== null && metadata.mtimeMs < before) {
        orNullWhenAbsentSync(() => unlinkSync(archivePath));
      }
    }
  }

  write(line: string): void {
    const bytes = Buffer.from(line);
    const day = this.now().toISOString().slice(0, 10);
    const maxBytes = this.options.maxBytes ?? DEFAULT_MAX_BYTES;
    if (this.bytes > 0 && (day !== this.day || this.bytes + bytes.length > maxBytes)) {
      this.rotate();
    }
    writeFileSync(this.fd, bytes);
    this.bytes += bytes.length;
    this.day = day;
  }

  private rotate(): void {
    fsyncSync(this.fd);
    this.closed = true;
    closeSync(this.fd);
    let archive: string;
    do {
      archive = `${this.file}.${this.now().toISOString().replaceAll(/[-:.]/gu, '')}-${this.serial++}`;
    } while (
      orNullWhenAbsentSync(() => statSync(archive)) !== null ||
      orNullWhenAbsentSync(() => statSync(`${archive}.gz`)) !== null
    );
    renameSync(this.file, archive);
    this.fd = openSync(this.file, 'a', 0o600);
    this.closed = false;
    fchmodSync(this.fd, 0o600);
    this.bytes = 0;
    const tmp = `${archive}.gz.tmp`;
    try {
      const compressed = gzipSync(readFileSync(archive));
      const tmpFd = openSync(tmp, 'wx', 0o600);
      try {
        fchmodSync(tmpFd, 0o600);
        writeFileSync(tmpFd, compressed);
        fsyncSync(tmpFd);
      } finally {
        closeSync(tmpFd);
      }
      renameSync(tmp, `${archive}.gz`);
      unlinkSync(archive);
    } catch (error) {
      try {
        orNullWhenAbsentSync(() => unlinkSync(tmp));
      } catch {
        // tolerates: best-effort temporary compressed log cleanup after rotation failure.
      }
      appendFileSync(
        this.fd,
        `[dev-log] compression failed; kept ${path.basename(archive)}: ${String(error)}\n`,
      );
    }
    this.prune();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    fsyncSync(this.fd);
    closeSync(this.fd);
  }
}

export interface LogFramer {
  push(bytes: Uint8Array): void;
  close(): void;
}

/** Frame arbitrary UTF-8 byte chunks into newline-terminated lines, preserving split code points. */
export function createLogFramer(writer: { write(line: string): void }): LogFramer {
  const decoder = new TextDecoder();
  let pending = '';
  return {
    push(bytes) {
      pending += decoder.decode(bytes, { stream: true });
      let end = pending.indexOf('\n');
      while (end >= 0) {
        writer.write(pending.slice(0, end + 1));
        pending = pending.slice(end + 1);
        end = pending.indexOf('\n');
      }
      if (pending.length > MAX_PENDING_LINE_BYTES) {
        writer.write(pending);
        pending = '';
      }
    },
    close() {
      pending += decoder.decode();
      if (pending) writer.write(pending);
      pending = '';
    },
  };
}
