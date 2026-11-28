import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import {
  type BuildAdmissionNotice,
  BuildAdmissionTurnRecordSchema,
  type BuildWaitReason,
} from './build-admission-contract.ts';

/** A record is bounded even if a long wait changes reason many times. */
const MAX_TURN_RECORD_BYTES = 4096;

/** The same completed guard records advance wave ordering and report progress. */
export class BuildAdmissionProgress {
  private cursor = 0;
  private waiting = false;
  private notify: ((notice: BuildAdmissionNotice) => void) | undefined;
  private pendingRead: Promise<void> | undefined;
  private didAdmit = false;
  private workMs: number | undefined;

  get admitted(): boolean {
    return this.didAdmit;
  }

  get durationMs(): number | undefined {
    return this.workMs;
  }

  constructor(
    private readonly file: string,
    private readonly turn: () => void,
  ) {}

  observe(notify: (notice: BuildAdmissionNotice) => void): void {
    this.notify = notify;
  }

  read(): Promise<void> {
    // tolerates: the previous reader received its error. A fresh read can still see the guard's outcome.
    const earlier = this.pendingRead?.catch(() => undefined) ?? Promise.resolve();
    const reading = earlier
      .then(() => this.readRecords())
      .finally(() => {
        if (this.pendingRead !== reading) return;
        this.pendingRead = undefined;
      });
    this.pendingRead = reading;
    return reading;
  }

  private async readRecords(): Promise<void> {
    const file = await open(
      this.file,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    ).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (file === null) return;
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.size < this.cursor)
        throw new Error('build-admission-turn-invalid');
      if (this.cursor === metadata.size) return;
      const buffer = Buffer.allocUnsafe(
        Math.min(MAX_TURN_RECORD_BYTES + 1, metadata.size - this.cursor),
      );
      // A writer can keep appending. Drain only up to the size observed when this read began.
      while (this.cursor < metadata.size) {
        const offset = this.cursor;
        const length = Math.min(buffer.length, metadata.size - offset);
        const { bytesRead } = await file.read(buffer, 0, length, offset);
        if (bytesRead === 0) return;
        const bytes = buffer.subarray(0, bytesRead);
        let start = 0;
        for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
          this.acceptLine(bytes.toString('utf8', start, end), end + 1 - start);
          start = end + 1;
        }
        if (start === 0 && bytesRead > MAX_TURN_RECORD_BYTES)
          throw new Error('build-admission-turn-record-too-large');
        // An incomplete last record starts at the cursor and will be read again after the write.
        if (start === 0 || offset + bytesRead === metadata.size) return;
      }
    } finally {
      await file.close();
    }
  }

  private acceptLine(line: string, bytes: number): void {
    const record = BuildAdmissionTurnRecordSchema.parse(parseJsonOrNull(line));
    const first = this.cursor === 0;
    this.cursor += bytes;
    if (first) this.turn();
    if (record.status === 'finished') this.workMs = record.durationMs;
    else {
      if (record.status === 'waiting') this.waiting = true;
      else this.didAdmit = true;
      this.notify?.(record);
    }
  }

  refused(reason: BuildWaitReason, waitMs: number): void {
    this.notify?.({ status: 'refused', reason, waitMs });
  }

  cancelled(): void {
    if (this.waiting && !this.admitted) this.notify?.({ status: 'cancelled' });
  }
}
