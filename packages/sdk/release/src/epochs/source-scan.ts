import path from 'node:path';
import { describeAppRecord } from './app-line.ts';
import {
  defaultSystemdJournalReader,
  type EpochJournalReader,
} from './journal-reader.ts';
import {
  inventoryLogFiles,
  LogFileError,
  type LogRecord,
  newReadTally,
  type ReadBudget,
  type ReadTally,
  readRecords,
  type StopReason,
} from './log-reader.ts';
import { parseNginxAccessLine, parseNginxErrorLine } from './nginx-line.ts';
import { isSevere } from './signature.ts';
import { type SignatureObservation, SignatureTable } from './signature-table.ts';
import type {
  EpochSourceKind,
  EpochSourceSpec,
  EpochSourceStatus,
  EpochStream,
  EpochWindowLimits,
  SourceReason,
} from './window-contract.ts';

/** The three instants of a window as epoch milliseconds. */
export interface WindowBounds {
  epochStart: number;
  windowFrom: number;
  to: number;
}

interface SourceCounters {
  /** Every record read, inside the epoch or not; the denominator a lost-record detail is stated against. */
  recordsRead: number;
  filesRead: number;
  filesSkippedBeforeEpoch: number;
  recordsInEpoch: number;
  recordsInWindow: number;
  /** Records whose time could not be placed, whatever their level. */
  untimestamped: number;
  /** Untimestamped records of level warn or worse (or a 5xx): events the window may have missed. */
  untimestampedSevere: number;
  unparsed: number;
}

export interface SourceScan {
  status: EpochSourceStatus;
  reasons: SourceReason[];
  table: SignatureTable;
  counters: SourceCounters;
  tally: ReadTally;
}

/** A record read for its time and, when it has something to count, its signature. */
interface Classified {
  at: number | undefined;
  observation: SignatureObservation | undefined;
}

const SERVER_ERROR_FLOOR = 500;
/** A file named `…-error.log`, `….err` or `err.log` is a process's stderr. */
const STDERR_FILE = /(?:^|[-_.])(?:err|error)(?:[-_.]|$)/;

function streamOf(kind: EpochSourceKind, file: string): EpochStream {
  if (kind === 'nginx-error') return 'err';
  if (kind === 'nginx-access') return 'out';
  return STDERR_FILE.test(path.basename(file)) ? 'err' : 'out';
}

function classify(
  kind: EpochSourceKind,
  record: LogRecord,
  stream: EpochStream,
  limits: EpochWindowLimits,
): Classified | undefined {
  if (kind === 'app') {
    const described = describeAppRecord(record, stream);
    if (!described) return undefined;
    if ('empty' in described) return { at: described.at, observation: undefined };
    const { at, severity, signature } = described;
    return { at, observation: { signature, severity, stream } };
  }
  if (kind === 'nginx-error') {
    const entry = parseNginxErrorLine(record.text, limits.nginxErrorTimeZone);
    if (!entry) return undefined;
    const { at, severity, signature } = entry;
    return { at, observation: { signature, severity, stream } };
  }
  const entry = parseNginxAccessLine(record.text);
  if (!entry) return undefined;
  if (entry.status < SERVER_ERROR_FLOOR) return { at: entry.at, observation: undefined };
  const http = { status: entry.status, route: entry.route };
  return {
    at: entry.at,
    observation: {
      signature: `HTTP ${entry.status} ${entry.route}`,
      severity: 'error',
      stream,
      http,
    },
  };
}

function reasonOf(error: LogFileError): SourceReason {
  const cause = error.cause;
  const errno =
    cause instanceof Error && 'code' in cause ? String(cause.code) : undefined;
  const file = path.basename(error.file);
  return { code: error.code, detail: errno === undefined ? file : `${file} (${errno})` };
}

/**
 * Reads every file of one source once, in mtime order, and folds its records into a
 * signature table. The caller's list is the whole truth about which files exist: a file that
 * cannot be opened is named in `reasons`, a source with nothing readable is `unavailable`, and
 * a budget or overflow leaves it `partial`. Zero is only ever a measured zero.
 */
export async function scanSource(
  spec: EpochSourceSpec,
  bounds: WindowBounds,
  limits: EpochWindowLimits,
  budget: ReadBudget,
  readJournal: EpochJournalReader = defaultSystemdJournalReader,
): Promise<SourceScan> {
  const inventory = await inventoryLogFiles(spec.files, bounds.epochStart);
  const table = new SignatureTable(limits.maxSignaturesPerSource, bounds.windowFrom);
  const tally = newReadTally();
  const counters: SourceCounters = {
    recordsRead: 0,
    filesRead: 0,
    filesSkippedBeforeEpoch: inventory.skippedBeforeEpoch,
    recordsInEpoch: 0,
    recordsInWindow: 0,
    untimestamped: 0,
    untimestampedSevere: 0,
    unparsed: 0,
  };
  const reasons: SourceReason[] = inventory.failures.map(reasonOf);
  if (spec.files.length === 0 && spec.journal === undefined)
    reasons.push({ code: 'no-files' });
  for (const detail of spec.unlisted ?? []) reasons.push({ code: 'not-listed', detail });

  /**
   * An independent record needs its own time: neighbours and file mtime do not prove an
   * event's date, even inside one window. Stack frames belong to the dated parent record
   * assembled by RecordAssembler and retain its time. Journal records carry systemd's own
   * `__REALTIME_TIMESTAMP` when the message body itself carries no stamp.
   */
  const takeFrom = (stream: EpochStream) => {
    return (record: LogRecord, fallbackAtMs?: number): void => {
      counters.recordsRead += 1;
      const classified = classify(spec.kind, record, stream, limits);
      if (!classified) {
        counters.unparsed += 1;
        return;
      }
      const at = classified.at ?? fallbackAtMs;
      if (at === undefined) {
        counters.untimestamped += 1;
        if (isSevereObservation(classified.observation))
          counters.untimestampedSevere += 1;
        return;
      }
      if (at < bounds.epochStart || at > bounds.to) return;
      const inWindow = at >= bounds.windowFrom;
      counters.recordsInEpoch += 1;
      if (inWindow) counters.recordsInWindow += 1;
      if (classified.observation) table.record(classified.observation, at, inWindow);
    };
  };

  let journalCompleted = false;
  if (spec.journal !== undefined) {
    tally.stoppedBy = budget.check(tally.bytes);
    if (tally.stoppedBy) {
      reasons.push(stopReason(tally.stoppedBy, true, 'journal'));
    } else {
      const takeOut = takeFrom('out');
      const takeErr = takeFrom('err');
      const result = await readJournal({
        journal: spec.journal,
        bounds,
        budget,
        tally,
        onEvent: (event) => {
          if (event.kind === 'unparsed') {
            counters.recordsRead += 1;
            counters.unparsed += 1;
            return;
          }
          (event.stream === 'err' ? takeErr : takeOut)(event.record, event.realtimeAtMs);
        },
      });
      if (result.unreadableDetail !== null) {
        reasons.push({ code: 'journal-unreadable', detail: result.unreadableDetail });
      } else if (tally.stoppedBy !== undefined) {
        reasons.push(stopReason(tally.stoppedBy, false, 'journal'));
      } else {
        journalCompleted = true;
      }
    }
  }

  for (const [index, file] of inventory.files.entries()) {
    tally.stoppedBy = budget.check(tally.bytes);
    if (tally.stoppedBy) {
      reasons.push(
        stopReason(
          tally.stoppedBy,
          counters.filesRead === 0,
          inventory.files.length - index,
        ),
      );
      break;
    }
    const stream = streamOf(spec.kind, file.path);
    try {
      const take = takeFrom(stream);
      for await (const record of readRecords(file, budget, tally)) take(record);
      counters.filesRead += 1;
    } catch (error) {
      if (!(error instanceof LogFileError)) throw error;
      reasons.push(reasonOf(error));
    }
    if (tally.stoppedBy) {
      reasons.push(
        stopReason(tally.stoppedBy, false, inventory.files.length - index - 1),
      );
      break;
    }
  }
  reasons.push(...lostRecordReasons(counters, tally, limits));
  if (table.overflowRecords > 0) {
    reasons.push({
      code: 'signature-overflow',
      detail: `${table.overflowRecords} record(s) beyond ${limits.maxSignaturesPerSource} signatures`,
    });
  }
  return {
    status: statusOf(spec, counters, reasons, journalCompleted),
    reasons,
    table,
    counters,
    tally,
  };
}

/** A record that may have said something new: warn or worse, or an nginx 5xx. */
function isSevereObservation(observation: SignatureObservation | undefined): boolean {
  return observation !== undefined && isSevere(observation.severity);
}

/**
 * What the reader could not read or place, and so cannot vouch for: a line that matches no
 * known shape (it may be a 5xx or an `[error]`), a line over `maxLineBytes` (its level was
 * never seen), and a warn-or-worse record whose time is unknown. An info record without a
 * time is noise: it is counted and does not cost the source its completeness.
 */
function lostRecordReasons(
  counters: SourceCounters,
  tally: ReadTally,
  limits: EpochWindowLimits,
): SourceReason[] {
  const reasons: SourceReason[] = [];
  const outOf = `of ${counters.recordsRead} records`;
  if (counters.unparsed > 0)
    reasons.push({ code: 'unparsed-records', detail: `${counters.unparsed} ${outOf}` });
  if (counters.untimestampedSevere > 0)
    reasons.push({
      code: 'untimestamped-severe-records',
      detail: `${counters.untimestampedSevere} ${outOf}`,
    });
  if (tally.oversizedLines > 0)
    reasons.push({
      code: 'oversized-lines',
      detail: `${tally.oversizedLines} line(s) over ${limits.maxLineBytes} bytes`,
    });
  return reasons;
}

/** A budget stop names its kind and how many listed files (or the journal stream) it left unread. */
function stopReason(
  stop: StopReason,
  beforeStart: boolean,
  unread: number | 'journal',
): SourceReason {
  return {
    code: beforeStart ? 'budget-exhausted-before-start' : stop,
    detail:
      unread === 'journal'
        ? `${stop}: journal stream not read in full`
        : `${stop}: ${unread} file(s) not read in full`,
  };
}

function statusOf(
  spec: EpochSourceSpec,
  counters: SourceCounters,
  reasons: readonly SourceReason[],
  journalCompleted: boolean,
): EpochSourceStatus {
  if (spec.journal !== undefined) {
    const measured = journalCompleted || counters.recordsRead > 0;
    if (!measured) return 'unavailable';
    return reasons.length === 0 ? 'complete' : 'partial';
  }
  const nothingMeasured = counters.filesRead === 0;
  const onlyOldFiles =
    spec.files.length > 0 && counters.filesSkippedBeforeEpoch === spec.files.length;
  if (nothingMeasured)
    return onlyOldFiles && reasons.length === 0 ? 'complete' : 'unavailable';
  return reasons.length === 0 ? 'complete' : 'partial';
}
