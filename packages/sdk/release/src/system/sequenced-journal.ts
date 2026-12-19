import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { mkdirExactMode, orNullWhenAbsent } from '../../../src/index.ts';
import { syncDirectory } from '../../../src/sync-directory.ts';
import { withKernelFileLock } from './kernel-file-lock.ts';

const DEFAULT_JOURNAL_BYTES = 4 * 1_048_576;
/** What one file may hold past its rotation size before a reader stops trusting it. */
const MAX_OVERRUN_BYTES = 1_048_576;

/** A record a sequenced journal holds: the journal numbers it, from 1, in the order it was written. */
interface Sequenced {
  readonly sequence: number;
}

export type SequencedJournalRead<Record> =
  | { readonly status: 'ok'; readonly records: Record[] }
  | { readonly status: 'corrupt' }
  | { readonly status: 'unavailable' };

/**
 * An append-only JSON Lines journal of numbered records, in two files that rotate: `current.jsonl`
 * is written, and becomes `previous.jsonl` when the next line would take it past its size. A
 * reader gets both, in sequence order, or is told the journal is corrupt (a torn or unparsable
 * line, a sequence that goes back) or unavailable (it cannot be read). Writers take one kernel
 * lock beside `current.jsonl`, so two processes never write the same sequence.
 */
export interface SequencedJournal<Record extends Sequenced> {
  readonly directory: string;
  read(): Promise<SequencedJournalRead<Record>>;
  /**
   * Number `record` and append it. With `duplicateOf`, a record the journal already holds that it
   * names is returned instead, so a retried write is written once.
   */
  append(
    record: Omit<Record, 'sequence'>,
    options?: { readonly duplicateOf?: (existing: Record) => boolean },
  ): Promise<Record>;
}

export function sequencedJournal<Record extends Sequenced>(input: {
  readonly directory: string;
  readonly schema: z.ZodType<Record>;
  /** The file mode a new journal file is created with. */
  readonly fileMode: number;
  readonly directoryMode: number;
  readonly maximumJournalBytes?: number;
}): SequencedJournal<Record> {
  const previous = path.join(input.directory, 'previous.jsonl');
  const current = path.join(input.directory, 'current.jsonl');
  const limit = input.maximumJournalBytes ?? DEFAULT_JOURNAL_BYTES;
  /*
   * The records each file held when it was last parsed, by the file's `dev:ino:size:mtime:ctime`.
   * A journal file only grows by an append or is replaced by the rename of a rotation, and either
   * moves that fingerprint, so an unchanged one holds the same lines. The node event indexer read
   * the application control and failure journals whole every two seconds and checked every line
   * against its schema: most of the CPU of a resident that otherwise answered nothing. The open
   * and the stat are synchronous for the same reader: each asynchronous file call in Bun is a round
   * trip through its thread pool, which cost more than the two system calls themselves.
   */
  const parsed = new Map<string, { fingerprint: string; records: readonly Record[] }>();

  function readFile(file: string, into: Record[]): 'ok' | 'corrupt' | 'unavailable' {
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if (isMissing(error)) return 'ok';
      throw error;
    }
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.size > BigInt(limit + MAX_OVERRUN_BYTES))
        return 'unavailable';
      const fingerprint = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      const cached = parsed.get(file);
      if (cached?.fingerprint === fingerprint) {
        into.push(...cached.records);
        return 'ok';
      }
      const bytes = readFileSync(fd, 'utf8');
      if (bytes && !bytes.endsWith('\n')) return 'corrupt';
      const records: Record[] = [];
      for (const line of bytes.split('\n').filter(Boolean)) {
        let decoded: unknown;
        try {
          decoded = JSON.parse(line);
        } catch {
          return 'corrupt';
        }
        const checked = input.schema.safeParse(decoded);
        if (!checked.success) return 'corrupt';
        records.push(checked.data);
      }
      into.push(...records);
      parsed.set(file, { fingerprint, records });
      return 'ok';
    } finally {
      closeSync(fd);
    }
  }

  async function read(): Promise<SequencedJournalRead<Record>> {
    const records: Record[] = [];
    try {
      for (const file of [previous, current]) {
        const status = readFile(file, records);
        if (status !== 'ok') return { status };
      }
    } catch {
      return { status: 'unavailable' };
    }
    records.sort((left, right) => left.sequence - right.sequence);
    const goesBack = records.some((record, index) => {
      const before = records[index - 1];
      return before !== undefined && record.sequence <= before.sequence;
    });
    return goesBack ? { status: 'corrupt' } : { status: 'ok', records };
  }

  async function currentSize(): Promise<number> {
    return (
      (await orNullWhenAbsent(async () => {
        const handle = await open(current, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          return (await handle.stat()).size;
        } finally {
          await handle.close();
        }
      })) ?? 0
    );
  }

  return {
    directory: input.directory,
    read,
    async append(record, options) {
      await mkdirExactMode(input.directory, {
        mode: input.directoryMode,
        recursive: true,
      });
      return withKernelFileLock(`${current}.lock`, async () => {
        const journal = await read();
        if (journal.status !== 'ok') {
          throw new Error(`journal ${input.directory} is ${journal.status}`);
        }
        const duplicate = options?.duplicateOf
          ? journal.records.find(options.duplicateOf)
          : undefined;
        if (duplicate) return duplicate;
        const sequence = (journal.records.at(-1)?.sequence ?? 0) + 1;
        const numbered = input.schema.parse({ ...record, sequence });
        const line = `${JSON.stringify(numbered)}\n`;
        const size = await currentSize();
        if (size > 0 && size + Buffer.byteLength(line) > limit) {
          await rm(previous, { force: true });
          await rename(current, previous);
        }
        const handle = await open(
          current,
          constants.O_APPEND |
            constants.O_CREAT |
            constants.O_WRONLY |
            constants.O_NOFOLLOW,
          input.fileMode,
        );
        try {
          await handle.write(line);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await syncDirectory(input.directory);
        return numbered;
      });
    },
  };
}
