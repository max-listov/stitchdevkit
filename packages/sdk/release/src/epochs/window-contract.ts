import { z } from 'zod';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { isTimeZone } from './nginx-time.ts';

/**
 * The one shape a log window leaves the engine in. The context/Markdown builder and the node
 * CLI both parse it; nothing in it is a raw log line, a sample or a literal taken from one.
 */
export const EPOCH_WINDOW_SCHEMA_VERSION = 'epoch-window/v1';

export const EpochSourceKindSchema = z.enum(['app', 'nginx-access', 'nginx-error']);
export type EpochSourceKind = z.infer<typeof EpochSourceKindSchema>;

/** Ordered from quiet to loud: a severity's rank is its index. */
export const EpochSeveritySchema = z.enum([
  'trace',
  'debug',
  'info',
  'warn',
  'error',
  'fatal',
]);
export type EpochSeverity = z.infer<typeof EpochSeveritySchema>;

/** `out` is stdout (or the nginx access log), `err` is stderr (or the nginx error log). */
const EpochStreamSchema = z.enum(['out', 'err']);
export type EpochStream = z.infer<typeof EpochStreamSchema>;

const EpochSourceStatusSchema = z.enum(['complete', 'partial', 'unavailable']);
export type EpochSourceStatus = z.infer<typeof EpochSourceStatusSchema>;

/** A systemd unit whose output is read from journald rather than a file path. */
const EpochJournalSpecSchema = z.strictObject({
  unit: z.string().min(1),
  namespace: z.string().min(1).nullable(),
});
export type EpochJournalSpec = z.infer<typeof EpochJournalSpecSchema>;

/** What the caller hands over: the engine reads these files or journal and discovers nothing. */
export const EpochSourceSpecSchema = z
  .object({
    id: z.string().min(1),
    kind: EpochSourceKindSchema,
    files: z.array(z.string().min(1)),
    journal: EpochJournalSpecSchema.optional(),
    /** Files the declaration names that could not be listed, and why; each keeps the source from being complete. */
    unlisted: z.array(z.string().min(1)).optional(),
  })
  .refine(
    (spec) =>
      spec.journal === undefined || (spec.kind === 'app' && spec.files.length === 0),
    'a journal source must have kind app and no file paths',
  );
export type EpochSourceSpec = z.infer<typeof EpochSourceSpecSchema>;

const EpochWindowLimitsSchema = z.object({
  maxBytesPerSource: z.number().int().positive(),
  maxMillis: z.number().int().positive(),
  maxSignaturesPerSource: z.number().int().positive(),
  maxReportedRowsPerSource: z.number().int().positive(),
  maxLineBytes: z.number().int().positive(),
  /** The IANA zone the nginx error log's wall-clock stamps are in. */
  nginxErrorTimeZone: z.string().min(1).refine(isTimeZone, 'is not a time zone'),
});
export type EpochWindowLimits = z.infer<typeof EpochWindowLimitsSchema>;

const GIBIBYTE = 1024 ** 3;

/** 120 s and 4 GiB bound one run on a shared node; 4096 keys keep a source's memory in MiB. */
export const DEFAULT_EPOCH_WINDOW_LIMITS: EpochWindowLimits = {
  maxBytesPerSource: 4 * GIBIBYTE,
  maxMillis: 120_000,
  maxSignaturesPerSource: 4096,
  maxReportedRowsPerSource: 500,
  maxLineBytes: 64 * 1024,
  nginxErrorTimeZone: 'UTC',
};

const SourceReasonCodeSchema = z.enum([
  'no-files',
  'file-unreadable',
  'file-unsupported',
  'file-not-safe',
  'journal-unreadable',
  'byte-budget',
  'time-budget',
  'aborted',
  'budget-exhausted-before-start',
  'signature-overflow',
  'not-listed',
  'unparsed-records',
  'untimestamped-severe-records',
  'oversized-lines',
]);

/** Why a source is not `complete`. `detail` names a file or a count, never log content. */
const SourceReasonSchema = z.object({
  code: SourceReasonCodeSchema,
  detail: z.string().optional(),
});
export type SourceReason = z.infer<typeof SourceReasonSchema>;

const CountSchema = z.number().int().nonnegative();

const SourceStatsSchema = z.object({
  filesRead: CountSchema,
  filesSkippedBeforeEpoch: CountSchema,
  bytesRead: CountSchema,
  /** Records stamped inside the epoch / inside the window. */
  recordsInEpoch: CountSchema,
  recordsInWindow: CountSchema,
  /** Records whose time could not be placed: no timestamp of their own and none provable from the record before them in the same file. */
  untimestamped: CountSchema,
  /** Records of a structured kind that matched no known line shape; each keeps the source from being complete. */
  unparsed: CountSchema,
  /** Lines over `maxLineBytes`, dropped unread; each keeps the source from being complete. */
  oversizedLines: CountSchema,
});

const SignatureRowSchema = z.object({
  signature: z.string(),
  severity: EpochSeveritySchema,
  countInWindow: CountSchema,
  countInEpoch: CountSchema,
  firstAt: UtcInstantSchema,
  lastAt: UtcInstantSchema,
  /** First seen in the epoch at or after the window start. */
  isNew: z.boolean(),
  streams: z.array(EpochStreamSchema),
});
export type SignatureRow = z.infer<typeof SignatureRowSchema>;

/** One normalised route and status that nginx answered with a 5xx in the window. */
const ServerErrorRowSchema = z.object({
  status: z.number().int().min(500).max(599),
  route: z.string(),
  countInWindow: CountSchema,
  firstAt: UtcInstantSchema,
  lastAt: UtcInstantSchema,
});
export type ServerErrorRow = z.infer<typeof ServerErrorRowSchema>;

const EpochSourceWindowSchema = z.object({
  id: z.string().min(1),
  kind: EpochSourceKindSchema,
  status: EpochSourceStatusSchema,
  reasons: z.array(SourceReasonSchema),
  stats: SourceStatsSchema,
  firstSeenInEpoch: UtcInstantSchema.nullable(),
  lastNewSignatureAt: UtcInstantSchema.nullable(),
  /** Days since the last new signature of severity warn or worse (or 5xx); null unless the whole source was read and understood. */
  daysClean: z.number().nonnegative().nullable(),
  /** Records whose signature found no room among `maxSignaturesPerSource` keys. */
  overflow: z.object({ records: CountSchema, limit: z.number().int().positive() }),
  /** Signatures seen in the window, new first, then by count; the rest are only counted. */
  signatures: z.array(SignatureRowSchema),
  omittedSignatures: CountSchema,
  serverErrors: z.array(ServerErrorRowSchema),
  omittedServerErrors: CountSchema,
});
export type EpochSourceWindow = z.infer<typeof EpochSourceWindowSchema>;

export const EpochWindowResultSchema = z.object({
  schema: z.literal(EPOCH_WINDOW_SCHEMA_VERSION),
  generatedAt: UtcInstantSchema,
  epochStart: UtcInstantSchema,
  windowFrom: UtcInstantSchema,
  to: UtcInstantSchema,
  limits: EpochWindowLimitsSchema,
  /** The smallest `daysClean` over the sources; null, with the reason in `daysCleanUnknown`, when any source cannot assert one. */
  daysClean: z.number().nonnegative().nullable(),
  daysCleanUnknown: z.string().nullable(),
  sources: z.array(EpochSourceWindowSchema),
});
export type EpochWindowResult = z.infer<typeof EpochWindowResultSchema>;
