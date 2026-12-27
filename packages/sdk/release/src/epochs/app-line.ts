import { z } from 'zod';
import { parseStrictIsoInstant } from '../../../src/calendar-date.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { normalizeText, severityRank, truncateText } from './signature.ts';
import type { EpochSeverity, EpochStream } from './window-contract.ts';

/** What one application log record says, in the form the window counts. */
export interface AppObservation {
  /** Epoch milliseconds from the record's own stamp, or undefined when it carries none. */
  at: number | undefined;
  severity: EpochSeverity;
  signature: string;
}

/** A dated log envelope without an application message is a measured empty record. */
export interface EmptyAppRecord {
  at: number;
  empty: true;
  severity?: never;
  signature?: never;
}

/** The record's text and the first indented line that followed it (a stack's first frame). */
export interface AppRecordText {
  text: string;
  frame: string | undefined;
}

/** Leading ISO-8601 timestamp prefix placed before the log text (`YYYY-MM-DDTHH:mm:ss.SSSZ: `). */
const ISO_PREFIX_STAMP =
  /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)):?\s?/;

/** Room for the head of a record and its first frame inside one signature (3 for ` @ `). */
const HEAD_CHARS = 110;
const FRAME_CHARS = 47;
const NO_MESSAGE = '<no message>';

/** A structured field of an unexpected type is absent, never an error: logs are not ours. */
const lenient = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);

const LabelSchema = z.union([z.string(), z.number()]);

const ErrorFieldSchema = z.looseObject({
  name: lenient(LabelSchema),
  code: lenient(LabelSchema),
  type: lenient(LabelSchema),
});

/**
 * The only fields of a structured line the window reads. Everything else in the object —
 * request bodies, user ids, headers — is never looked at, which is the PII boundary.
 */
const StructuredLineSchema = z.looseObject({
  level: lenient(LabelSchema),
  msg: lenient(z.string()),
  message: lenient(z.string()),
  err: lenient(ErrorFieldSchema),
  cause: lenient(ErrorFieldSchema),
  status: lenient(z.number().int()),
  time: lenient(LabelSchema),
  timestamp: lenient(LabelSchema),
  ts: lenient(LabelSchema),
});
type StructuredLine = z.infer<typeof StructuredLineSchema>;

/** pino and bunyan number their levels in tens. */
const NUMERIC_LEVELS: ReadonlyMap<number, EpochSeverity> = new Map([
  [10, 'trace'],
  [20, 'debug'],
  [30, 'info'],
  [40, 'warn'],
  [50, 'error'],
  [60, 'fatal'],
]);

const NAMED_LEVELS: ReadonlyMap<string, EpochSeverity> = new Map([
  ['trace', 'trace'],
  ['verbose', 'trace'],
  ['debug', 'debug'],
  ['info', 'info'],
  ['log', 'info'],
  ['warn', 'warn'],
  ['warning', 'warn'],
  ['error', 'error'],
  ['err', 'error'],
  ['fatal', 'fatal'],
  ['critical', 'fatal'],
  ['panic', 'fatal'],
]);

function severityOfLevel(level: string | number | undefined): EpochSeverity {
  if (typeof level === 'number') return NUMERIC_LEVELS.get(level) ?? 'info';
  return NAMED_LEVELS.get(level?.toLowerCase() ?? '') ?? 'info';
}

const LEADING_LEVEL = /^\W*(trace|debug|info|warn(?:ing)?|error|fatal|critical)\b/i;
/** `level=error`, as logfmt and most Go loggers write it. */
const LOGFMT_LEVEL = /(?<![\p{L}\p{N}_])level="?([a-z]+)/iu;
/** A level written in capitals after a timestamp or a `[tag]`: `2026-10-01 10:00 ERROR db down`. */
const CAPITAL_LEVEL =
  /(?<![\p{L}\p{N}_])(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL|PANIC)(?![\p{L}\p{N}_])/u;
/** Where in a line a level word can be a level and not a word of the message. */
const LEVEL_SEARCH_CHARS = 64;
const THROWN_ERROR_NAME = /^(?:[\w$]+\.)*[\w$]*(?:Error|Exception)\b/;
const UNHANDLED = /^(?:Unhandled|Uncaught)/i;

/**
 * A plain-text record states its level up front, as `level=…` or in capitals near its
 * start, or is a thrown error; otherwise it is info.
 */
function severityOfText(text: string): EpochSeverity {
  const level =
    LEADING_LEVEL.exec(text)?.[1] ??
    LOGFMT_LEVEL.exec(text)?.[1] ??
    CAPITAL_LEVEL.exec(text.slice(0, LEVEL_SEARCH_CHARS))?.[1];
  if (level !== undefined) return severityOfLevel(level);
  if (THROWN_ERROR_NAME.test(text) || UNHANDLED.test(text)) return 'error';
  return 'info';
}

/** A number below this is epoch seconds (it is year 5138 as seconds, 1973 as milliseconds). */
const SECONDS_CEILING = 1e11;
const MS_PER_SECOND = 1000;

function instantOf(value: string | number | undefined): number | undefined {
  if (typeof value === 'number')
    return Number.isFinite(value)
      ? value < SECONDS_CEILING
        ? value * MS_PER_SECOND
        : value
      : undefined;
  return value === undefined ? undefined : parseStrictIsoInstant(value);
}

function describeFields(fields: StructuredLine): string {
  const failure = fields.err ?? fields.cause;
  const failureLabel = [failure?.name, failure?.code, failure?.type]
    .filter((part) => part !== undefined)
    .map((part) => normalizeText(String(part), 40))
    .join('/');
  return [
    normalizeText(fields.msg ?? fields.message ?? NO_MESSAGE, HEAD_CHARS),
    failureLabel === '' ? undefined : `err ${failureLabel}`,
    fields.status === undefined ? undefined : `status ${fields.status}`,
  ]
    .filter((part) => part !== undefined)
    .join(' | ');
}

function parseStructured(body: string): StructuredLine | undefined {
  if (!body.startsWith('{')) return undefined;
  /* A brace that opens a prose line is not JSON after all: the line is read as text. */
  const parsed = StructuredLineSchema.safeParse(parseJsonOrNull(body));
  return parsed.success ? parsed.data : undefined;
}

/**
 * Reads one application record: a structured line through its allowlisted fields, a text line
 * through normalisation. Text on the error stream is at least a warning, because that stream
 * is where the process puts what it did not mean to say.
 */
export function describeAppRecord(
  record: AppRecordText,
  stream: EpochStream,
): AppObservation | EmptyAppRecord | undefined {
  const stamp = ISO_PREFIX_STAMP.exec(record.text);
  const body = stamp ? record.text.slice(stamp[0].length) : record.text;
  const structured = parseStructured(body);
  const at =
    instantOf(stamp?.[1]) ??
    instantOf(structured?.time) ??
    instantOf(structured?.timestamp) ??
    instantOf(structured?.ts);

  if (stamp && at !== undefined && body.trim() === '' && record.frame === undefined)
    return { at, empty: true };

  const declared = structured ? severityOfLevel(structured.level) : severityOfText(body);
  const severity =
    stream === 'err' && severityRank(declared) < severityRank('warn') ? 'warn' : declared;

  const head = structured ? describeFields(structured) : normalizeText(body, HEAD_CHARS);
  if (head === '') return undefined;
  const signature = record.frame
    ? `${head} @ ${normalizeText(record.frame, FRAME_CHARS)}`
    : head;
  return { at, severity, signature: truncateText(signature) };
}
