import { z } from 'zod';
import {
  declaredEnvironment,
  MAX_COMMAND_TIMEOUT_MS,
  runFiniteCommand,
} from '../../../src/command.ts';
import { CommandStartError, overranCommandBound } from '../../../src/command-error.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { commandEnvironment } from '../engine/command.ts';
import {
  isJournalctlEmptyNamespaceExit,
  JOURNAL_NO_ENTRIES_LINE,
} from '../foreign-text/journalctl.ts';
import { formatJournalctlSinceUtc } from '../host-apps/log-query.ts';
import { causeTree } from '../terminal/cause-tree.ts';
import {
  CONTINUATION,
  LineSplitter,
  type LogRecord,
  type ReadBudget,
  type ReadTally,
} from './log-reader.ts';
import type { EpochJournalSpec, EpochStream } from './window-contract.ts';

export type JournalStreamEvent =
  | {
      kind: 'record';
      record: LogRecord;
      stream: EpochStream;
      realtimeAtMs: number | undefined;
    }
  | { kind: 'unparsed' };

export interface EpochJournalReadResult {
  /** Closed, PII-safe failure token when `journalctl` could not complete; `null` on success or budget stop. */
  readonly unreadableDetail: string | null;
}

export type EpochJournalReader = (input: {
  journal: EpochJournalSpec;
  bounds: { epochStart: number; to: number };
  budget: ReadBudget;
  tally: ReadTally;
  onEvent: (event: JournalStreamEvent) => void;
}) => Promise<EpochJournalReadResult>;

export interface SystemdJournalReaderOptions {
  /** Overrides `journalctl` executable path for tests without modifying the host PATH. */
  readonly journalctl?: string;
  /** Overrides finite command execution for tests without spawning a subprocess. */
  readonly runCommand?: typeof runFiniteCommand;
}

/** Envelope overhead above escaped `MESSAGE` bytes (`__CURSOR`, timestamps, metadata). */
const JOURNAL_JSON_ENVELOPE_BYTES = 4096;
/** Worst-case UTF-8 byte expansion for JSON string escaping (`\u001b`, 6x) or byte-array encoding (`[255,...]`, 5x). */
const JOURNAL_JSON_EXPANSION_FACTOR = 6;
/** Bounded diagnostic capture used only to recognise an empty systemd journal namespace. */
const EMPTY_NAMESPACE_DIAGNOSTIC_MAX_BYTES = 4096;
const SYSLOG_WARNING_PRIORITY = 4;
const PRIORITY_DIGITS = /^\d+$/;
const ERRNO_TOKEN = /^[A-Z][A-Z0-9_]{0,23}$/;
const SIGNAL_TOKEN = /^SIG[A-Z0-9_]{1,16}$/;
const REALTIME_USEC = /^\d{10,20}$/;

const JournalJsonRecordSchema = z.looseObject({
  MESSAGE: z.union([z.string(), z.array(z.number().int().min(0).max(255))]),
  PRIORITY: z.union([z.string(), z.number()]).optional(),
  __REALTIME_TIMESTAMP: z.string().optional(),
});

function decodeMessage(raw: string | number[]): string {
  if (typeof raw === 'string') return raw;
  return new TextDecoder('utf-8', { fatal: false }).decode(Uint8Array.from(raw));
}

function streamOfPriority(raw: string | number | undefined): EpochStream {
  if (raw === undefined) return 'out';
  if (typeof raw === 'string' && !PRIORITY_DIGITS.test(raw.trim())) return 'out';
  const priority = typeof raw === 'number' ? raw : Number(raw.trim());
  return Number.isInteger(priority) &&
    priority >= 0 &&
    priority <= SYSLOG_WARNING_PRIORITY
    ? 'err'
    : 'out';
}

function realtimeMsOf(raw: string | undefined): number | undefined {
  if (raw === undefined || !REALTIME_USEC.test(raw)) return undefined;
  const ms = Number(BigInt(raw) / 1_000n);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

/**
 * Joins indented stack frames to the preceding record on the same stream while keeping each
 * record's own stream and journald timestamp intact across boundaries.
 */
class JournalRecordAssembler {
  #pending:
    | {
        record: LogRecord;
        stream: EpochStream;
        realtimeAtMs: number | undefined;
      }
    | undefined;

  push(
    line: string,
    stream: EpochStream,
    realtimeAtMs: number | undefined,
    emit: (event: JournalStreamEvent) => void,
  ): void {
    if (CONTINUATION.test(line)) {
      if (this.#pending && this.#pending.stream === stream) {
        if (this.#pending.record.frame === undefined)
          this.#pending.record.frame = line.trim();
        return;
      }
      if (this.#pending) {
        emit({ kind: 'record', ...this.#pending });
        this.#pending = undefined;
      }
      this.#pending = {
        record: { text: line.trim(), frame: undefined },
        stream,
        realtimeAtMs,
      };
      return;
    }
    if (line.trim() === '') return;
    if (this.#pending) emit({ kind: 'record', ...this.#pending });
    this.#pending = { record: { text: line, frame: undefined }, stream, realtimeAtMs };
  }

  flush(emit: (event: JournalStreamEvent) => void): void {
    if (!this.#pending) return;
    emit({ kind: 'record', ...this.#pending });
    this.#pending = undefined;
  }
}

class BoundedBytesBuffer {
  #chunks: Uint8Array[] = [];
  #bytes = 0;
  #truncated = false;

  constructor(private readonly maxBytes: number) {}

  get truncated(): boolean {
    return this.#truncated;
  }

  appendBytes(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    if (this.#bytes >= this.maxBytes) {
      this.#truncated = true;
      return;
    }
    const remaining = this.maxBytes - this.#bytes;
    if (bytes.byteLength > remaining) {
      this.#chunks.push(Uint8Array.from(bytes.subarray(0, remaining)));
      this.#bytes = this.maxBytes;
      this.#truncated = true;
      return;
    }
    this.#chunks.push(Uint8Array.from(bytes));
    this.#bytes += bytes.byteLength;
  }

  appendText(text: string): void {
    if (text.length === 0) return;
    if (this.#bytes >= this.maxBytes) {
      this.#truncated = true;
      return;
    }
    this.appendBytes(Buffer.from(text, 'utf8'));
  }

  text(): string {
    if (this.#chunks.length === 0) return '';
    return new TextDecoder('utf-8', { fatal: false }).decode(
      Buffer.concat(this.#chunks, this.#bytes),
    );
  }
}

function safeErrnoOf(error: unknown): string | undefined {
  for (const value of causeTree(error, 4)) {
    if (value instanceof Error && 'code' in value && typeof value.code === 'string') {
      if (ERRNO_TOKEN.test(value.code)) return value.code;
    }
  }
  return undefined;
}

function failureDetailOf(outcome: {
  exitCode: number | null;
  signal: string | null;
}): string {
  if (outcome.signal !== null) {
    return SIGNAL_TOKEN.test(outcome.signal)
      ? `journalctl terminated by ${outcome.signal}`
      : 'journalctl terminated by signal';
  }
  if (outcome.exitCode !== null) return `journalctl exited ${outcome.exitCode}`;
  return 'journalctl failed';
}

function journalctlArgs(
  journal: EpochJournalSpec,
  bounds: { epochStart: number; to: number },
): string[] {
  /*
   * `formatJournalctlSinceUtc` formats milliseconds (`YYYY-MM-DD HH:MM:SS.sss000 UTC`) and
   * `--until` is inclusive to the microsecond, so adding 1 ms prevents cutting off records
   * logged inside the final millisecond (`bounds.to + 1..999 µs`). Exact millisecond bounds
   * are enforced by `scanSource`.
   */
  return [
    ...(journal.namespace ? [`--namespace=${journal.namespace}`] : []),
    '--unit',
    journal.unit,
    '--since',
    formatJournalctlSinceUtc(new Date(bounds.epochStart)),
    '--until',
    formatJournalctlSinceUtc(new Date(bounds.to + 1)),
    '--no-pager',
    '--output=json',
    '--all',
    '--output-fields=MESSAGE,PRIORITY,_TRANSPORT',
  ];
}

/**
 * Streams a systemd unit's journal for one epoch window through `runFiniteCommand` in constant
 * memory, honouring the shared `ReadBudget`. Empty journal namespaces report a measured zero;
 * real `journalctl` errors return a closed PII-safe token so `assertNoRawPersonalData` never fails.
 */
export function createSystemdJournalReader(
  options: SystemdJournalReaderOptions = {},
): EpochJournalReader {
  const executable = options.journalctl ?? 'journalctl';
  const runCommand = options.runCommand ?? runFiniteCommand;

  return async ({ journal, bounds, budget, tally, onEvent }) => {
    const remainingMs = budget.remainingMs();
    if (remainingMs <= 0) {
      tally.stoppedBy = budget.signal?.aborted ? 'aborted' : 'time-budget';
      return { unreadableDetail: null };
    }

    const controller = new AbortController();
    const externalSignal = budget.signal;
    const onExternalAbort = (): void => {
      tally.stoppedBy ??= 'aborted';
      controller.abort();
    };
    if (externalSignal?.aborted) {
      tally.stoppedBy = 'aborted';
      return { unreadableDetail: null };
    }
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    const rawLineMaxBytes =
      budget.maxLineBytes * JOURNAL_JSON_EXPANSION_FACTOR + JOURNAL_JSON_ENVELOPE_BYTES;
    const splitter = new LineSplitter(rawLineMaxBytes, tally);
    const assembler = new JournalRecordAssembler();
    const nonJsonStdout = new BoundedBytesBuffer(EMPTY_NAMESPACE_DIAGNOSTIC_MAX_BYTES);
    const stderrBytes = new BoundedBytesBuffer(EMPTY_NAMESPACE_DIAGNOSTIC_MAX_BYTES);
    let validEntries = 0;
    let deferredUnparsed = 0;

    const flushDeferredUnparsed = (): void => {
      while (deferredUnparsed > 0) {
        deferredUnparsed -= 1;
        onEvent({ kind: 'unparsed' });
      }
    };

    const handleLine = (rawLine: string): void => {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0 || trimmed === JOURNAL_NO_ENTRIES_LINE) return;
      const parsed = JournalJsonRecordSchema.safeParse(parseJsonOrNull(trimmed));
      if (!parsed.success) {
        if (validEntries === 0) {
          deferredUnparsed += 1;
          nonJsonStdout.appendText(`${trimmed}\n`);
        } else {
          onEvent({ kind: 'unparsed' });
        }
        return;
      }
      if (validEntries === 0) flushDeferredUnparsed();
      validEntries += 1;
      const message = decodeMessage(parsed.data.MESSAGE);
      if (Buffer.byteLength(message, 'utf8') > budget.maxLineBytes) {
        tally.oversizedLines += 1;
        return;
      }
      const stream = streamOfPriority(parsed.data.PRIORITY);
      const realtimeAtMs = realtimeMsOf(parsed.data.__REALTIME_TIMESTAMP);
      for (const piece of message.split(/\r?\n/)) {
        assembler.push(piece, stream, realtimeAtMs, onEvent);
      }
    };

    try {
      const outcome = await runCommand({
        argv: [executable, ...journalctlArgs(journal, bounds)],
        cwd: '/',
        environment: declaredEnvironment(
          commandEnvironment({ pathPolicy: 'bounded-system' }),
        ),
        descendants: 'terminate-after-leader',
        timeoutMs: Math.min(MAX_COMMAND_TIMEOUT_MS, Math.max(1, Math.ceil(remainingMs))),
        signal: controller.signal,
        output: {
          stream: (bytes, channel) => {
            if (channel === 'stderr') {
              stderrBytes.appendBytes(bytes);
              return;
            }
            if (tally.stoppedBy !== undefined) return;
            const chunk = Buffer.from(bytes);
            tally.bytes += chunk.length;
            for (const line of splitter.push(chunk)) handleLine(line);
            const stop = budget.check(tally.bytes);
            if (stop !== undefined) {
              tally.stoppedBy = stop;
              controller.abort();
            }
          },
        },
      });

      if (tally.stoppedBy !== undefined) {
        flushDeferredUnparsed();
        assembler.flush(onEvent);
        return { unreadableDetail: null };
      }

      const trailingLine = splitter.end();
      if (trailingLine !== undefined) handleLine(trailingLine);
      assembler.flush(onEvent);

      if (outcome.exitCode !== 0) {
        if (
          outcome.exitCode !== null &&
          journal.namespace !== null &&
          validEntries === 0 &&
          !nonJsonStdout.truncated &&
          !stderrBytes.truncated &&
          isJournalctlEmptyNamespaceExit({
            exitCode: outcome.exitCode,
            stdout: nonJsonStdout.text(),
            stderr: stderrBytes.text(),
          })
        ) {
          return { unreadableDetail: null };
        }
        return { unreadableDetail: failureDetailOf(outcome) };
      }

      flushDeferredUnparsed();
      return { unreadableDetail: null };
    } catch (error) {
      assembler.flush(onEvent);
      if (tally.stoppedBy !== undefined) {
        flushDeferredUnparsed();
        return { unreadableDetail: null };
      }
      if (externalSignal?.aborted) {
        flushDeferredUnparsed();
        tally.stoppedBy = 'aborted';
        return { unreadableDetail: null };
      }
      if (overranCommandBound(error, 'timeout')) {
        flushDeferredUnparsed();
        tally.stoppedBy = 'time-budget';
        return { unreadableDetail: null };
      }
      if (overranCommandBound(error, 'output-budget')) {
        flushDeferredUnparsed();
        tally.stoppedBy = 'byte-budget';
        return { unreadableDetail: null };
      }
      if (error instanceof CommandStartError) {
        const errno = safeErrnoOf(error);
        return {
          unreadableDetail:
            errno === undefined
              ? 'journalctl unavailable'
              : `journalctl unavailable (${errno})`,
        };
      }
      throw error;
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  };
}

export const defaultSystemdJournalReader: EpochJournalReader =
  createSystemdJournalReader();
