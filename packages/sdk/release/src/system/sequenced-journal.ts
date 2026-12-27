import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing, orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { syncDirectory } from '../../../src/sync-directory.ts';
import { withKernelFileLock } from './kernel-file-lock.ts';

const DEFAULT_JOURNAL_BYTES = 4 * 1_048_576;
/** What one file may hold past its rotation size before a reader stops trusting it. */
const MAX_OVERRUN_BYTES = 1_048_576;

/** A record a sequenced journal holds: the journal numbers it, from 1, in the order it was written. */
interface Sequenced {
  readonly sequence: number;
}

type SequencedJournalCorruptReason =
  'unterminated-line' | 'malformed-json' | 'invalid-record' | 'sequence-regression';

/** Classification of a valid JSON line that did not match the caller's strict record schema. */
export type SequencedJournalUnmatchedVerdict =
  | { readonly kind: 'skip-newer'; readonly sequence: number }
  | { readonly kind: 'incompatible-contract'; readonly detail: string }
  | { readonly kind: 'corrupt'; readonly detail: string };

export type SequencedJournalRead<Record> =
  | {
      readonly status: 'ok';
      readonly records: Record[];
      /** Highest observed sequence across all valid lines, including skipped newer-contract records. */
      readonly lastSequence: number;
      /** Count of valid newer-contract records tolerated and skipped without declaring corruption. */
      readonly skippedNewerCount: number;
    }
  | {
      readonly status: 'corrupt';
      readonly reason: SequencedJournalCorruptReason;
      readonly detail: string;
    }
  | {
      readonly status: 'incompatible-contract';
      readonly detail: string;
    }
  | {
      readonly status: 'unavailable';
      readonly detail?: string;
    };

/**
 * An append-only JSON Lines journal of numbered records, in two files that rotate: `current.jsonl`
 * is written, and becomes `previous.jsonl` when the next line would take it past its size. A
 * reader gets both, in sequence order, or is told whether the journal is corrupt (a torn or
 * unparsable line, a structurally broken record, or a sequence that goes back), carries an
 * unsupported contract version, or is unavailable (it cannot be read). Writers take one kernel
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

interface ParsedEntry<Record> {
  readonly sequence: number;
  readonly record?: Record;
}

function firstZodIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return 'schema validation failed';
  const at = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
  return `${at}${issue.message}`;
}

function defaultClassifyUnmatched(
  decoded: unknown,
  error: z.ZodError,
): SequencedJournalUnmatchedVerdict {
  if (typeof decoded === 'object' && decoded !== null && !Array.isArray(decoded)) {
    const fields = new Map<string, unknown>(Object.entries(decoded));
    const schema = fields.get('schema');
    const sequence = fields.get('sequence');
    const schemaMismatch = error.issues.some(
      (issue) => issue.path.length === 1 && issue.path[0] === 'schema',
    );
    if (
      schemaMismatch &&
      typeof schema === 'string' &&
      schema.length > 0 &&
      typeof sequence === 'number' &&
      Number.isInteger(sequence) &&
      sequence > 0
    ) {
      return {
        kind: 'incompatible-contract',
        detail: `uses unsupported contract "${schema}" (not file corruption)`,
      };
    }
  }
  return { kind: 'corrupt', detail: firstZodIssue(error) };
}

export function sequencedJournal<Record extends Sequenced>(input: {
  readonly directory: string;
  readonly schema: z.ZodType<Record>;
  /** The file mode a new journal file is created with. */
  readonly fileMode: number;
  readonly directoryMode: number;
  readonly maximumJournalBytes?: number;
  /** Optional classifier distinguishing forward-compatible or incompatible contract records from corruption. */
  readonly classifyUnmatchedRecord?: (
    decoded: unknown,
    error: z.ZodError,
  ) => SequencedJournalUnmatchedVerdict;
  /** Optional normalization applied once when caching parsed records or returning appended records. */
  readonly normalizeRecord?: (record: Record) => Record;
  /** Optional wire serializer applied to validated records immediately before writing JSONL bytes. */
  readonly serializeRecord?: (record: Record) => Record;
}): SequencedJournal<Record> {
  const previous = path.join(input.directory, 'previous.jsonl');
  const current = path.join(input.directory, 'current.jsonl');
  const limit = input.maximumJournalBytes ?? DEFAULT_JOURNAL_BYTES;
  const classifyUnmatched = input.classifyUnmatchedRecord ?? defaultClassifyUnmatched;
  /*
   * The entries each file held when it was last parsed, by the file's `dev:ino:size:mtime:ctime`.
   * A journal file only grows by an append or is replaced by the rename of a rotation, and either
   * moves that fingerprint, so an unchanged one holds the same lines. The node event indexer read
   * the application control and failure journals whole every two seconds and checked every line
   * against its schema: most of the CPU of a resident that otherwise answered nothing. The open
   * and the stat are synchronous for the same reader: each asynchronous file call in Bun is a round
   * trip through its thread pool, which cost more than the two system calls themselves.
   */
  const parsed = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly entries: readonly ParsedEntry<Record>[];
      readonly skippedNewerCount: number;
    }
  >();

  type FileReadOutcome =
    | { readonly status: 'ok'; readonly skippedNewerCount: number }
    | {
        readonly status: 'corrupt';
        readonly reason: SequencedJournalCorruptReason;
        readonly detail: string;
      }
    | { readonly status: 'incompatible-contract'; readonly detail: string }
    | { readonly status: 'unavailable'; readonly detail: string };

  function readFile(file: string, into: ParsedEntry<Record>[]): FileReadOutcome {
    const fileLabel = path.basename(file);
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if (isMissing(error)) return { status: 'ok', skippedNewerCount: 0 };
      throw error;
    }
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.size > BigInt(limit + MAX_OVERRUN_BYTES)) {
        return {
          status: 'unavailable',
          detail: `${fileLabel} is not a regular file within the journal size bound`,
        };
      }
      const fingerprint = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      const cached = parsed.get(file);
      if (cached?.fingerprint === fingerprint) {
        into.push(...cached.entries);
        return { status: 'ok', skippedNewerCount: cached.skippedNewerCount };
      }
      const bytes = readFileSync(fd, 'utf8');
      if (bytes.length > 0 && !bytes.endsWith('\n')) {
        return {
          status: 'corrupt',
          reason: 'unterminated-line',
          detail: `${fileLabel} ends with an unterminated line (truncated write)`,
        };
      }
      const entries: ParsedEntry<Record>[] = [];
      let skippedNewerCount = 0;
      const lines = bytes.split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        if (line.length === 0) continue;
        const lineNumber = index + 1;
        let decoded: unknown;
        try {
          decoded = JSON.parse(line);
        } catch (error) {
          // tolerates: malformed JSON line is reported as a corrupt journal with its exact line number.
          return {
            status: 'corrupt',
            reason: 'malformed-json',
            detail: `${fileLabel}:${lineNumber} is malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
        const checked = input.schema.safeParse(decoded);
        if (checked.success) {
          const record = input.normalizeRecord
            ? input.normalizeRecord(checked.data)
            : checked.data;
          entries.push({ sequence: record.sequence, record });
          continue;
        }
        const verdict = classifyUnmatched(decoded, checked.error);
        if (verdict.kind === 'skip-newer') {
          if (!Number.isInteger(verdict.sequence) || verdict.sequence < 1) {
            return {
              status: 'corrupt',
              reason: 'invalid-record',
              detail: `${fileLabel}:${lineNumber} has an invalid positive integer sequence`,
            };
          }
          entries.push({ sequence: verdict.sequence });
          skippedNewerCount += 1;
          continue;
        }
        if (verdict.kind === 'incompatible-contract') {
          return {
            status: 'incompatible-contract',
            detail: `${fileLabel}:${lineNumber} ${verdict.detail}`,
          };
        }
        return {
          status: 'corrupt',
          reason: 'invalid-record',
          detail: `${fileLabel}:${lineNumber} ${verdict.detail}`,
        };
      }
      into.push(...entries);
      parsed.set(file, { fingerprint, entries, skippedNewerCount });
      return { status: 'ok', skippedNewerCount };
    } finally {
      closeSync(fd);
    }
  }

  async function read(): Promise<SequencedJournalRead<Record>> {
    const entries: ParsedEntry<Record>[] = [];
    let skippedNewerCount = 0;
    try {
      for (const file of [previous, current]) {
        const outcome = readFile(file, entries);
        if (outcome.status !== 'ok') return outcome;
        skippedNewerCount += outcome.skippedNewerCount;
      }
    } catch (error) {
      // tolerates: unreadable journal file (permissions, I/O error) returns unavailable instead of throwing.
      return {
        status: 'unavailable',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    entries.sort((left, right) => left.sequence - right.sequence);
    for (let index = 1; index < entries.length; index += 1) {
      const before = entries[index - 1];
      const entry = entries[index];
      if (
        before !== undefined &&
        entry !== undefined &&
        entry.sequence <= before.sequence
      ) {
        return {
          status: 'corrupt',
          reason: 'sequence-regression',
          detail: `sequence ${entry.sequence} does not advance past ${before.sequence}`,
        };
      }
    }
    const records: Record[] = [];
    for (const entry of entries) {
      if (entry.record !== undefined) records.push(entry.record);
    }
    return {
      status: 'ok',
      records,
      lastSequence: entries.at(-1)?.sequence ?? 0,
      skippedNewerCount,
    };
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
          const detail = journal.detail ? `: ${journal.detail}` : '';
          throw new Error(`journal ${input.directory} is ${journal.status}${detail}`);
        }
        const duplicate = options?.duplicateOf
          ? journal.records.find(options.duplicateOf)
          : undefined;
        if (duplicate) return duplicate;
        const sequence = journal.lastSequence + 1;
        const numbered = input.schema.parse({ ...record, sequence });
        const toWrite = input.serializeRecord
          ? input.schema.parse(input.serializeRecord(numbered))
          : numbered;
        const line = `${JSON.stringify(toWrite)}\n`;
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
        return input.normalizeRecord ? input.normalizeRecord(numbered) : numbered;
      });
    },
  };
}
