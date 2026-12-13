import type { EpochJournalReader } from './journal-reader.ts';
import { ReadBudget } from './log-reader.ts';
import { assertNoRawPersonalData } from './signature.ts';
import { type SourceScan, scanSource, type WindowBounds } from './source-scan.ts';
import {
  DEFAULT_EPOCH_WINDOW_LIMITS,
  EPOCH_WINDOW_SCHEMA_VERSION,
  type EpochSourceSpec,
  EpochSourceSpecSchema,
  type EpochSourceWindow,
  type EpochWindowLimits,
  type EpochWindowResult,
  EpochWindowResultSchema,
} from './window-contract.ts';

export interface EpochWindowRequest {
  /** Instants as ISO strings; records before `epochStart` or after `to` are not counted. */
  epochStart: string;
  windowFrom: string;
  to: string;
  sources: readonly EpochSourceSpec[];
  limits?: Partial<EpochWindowLimits>;
  signal?: AbortSignal;
  readJournal?: EpochJournalReader;
}

const DAY_MS = 86_400_000;
/** Days are reported to a tenth: a fresh epoch is clean for hours, not for zero days. */
const DAY_DECIMALS = 10;

function boundsOf(request: EpochWindowRequest): WindowBounds {
  const bounds = {
    epochStart: Date.parse(request.epochStart),
    windowFrom: Date.parse(request.windowFrom),
    to: Date.parse(request.to),
  };
  if (!Object.values(bounds).every(Number.isFinite)) {
    throw new RangeError('an epoch window needs three valid instants');
  }
  if (!(bounds.epochStart <= bounds.windowFrom && bounds.windowFrom <= bounds.to)) {
    throw new RangeError('an epoch window needs epochStart <= windowFrom <= to');
  }
  return bounds;
}

const instant = (milliseconds: number | undefined): string | null =>
  milliseconds === undefined ? null : new Date(milliseconds).toISOString();

/**
 * Days from the last new severe signature to the window's end; with none in the whole
 * epoch, the days since the epoch began. Only a source that was read in full and understood
 * can say so: a partial or unreadable one has no answer, not a clean one.
 */
function daysCleanOf(scan: SourceScan, bounds: WindowBounds): number | null {
  if (scan.status !== 'complete') return null;
  const since = scan.table.lastSevereFirstAt() ?? bounds.epochStart;
  const days = Math.max(0, bounds.to - since) / DAY_MS;
  return Math.round(days * DAY_DECIMALS) / DAY_DECIMALS;
}

function describeSource(
  spec: EpochSourceSpec,
  scan: SourceScan,
  bounds: WindowBounds,
  limits: EpochWindowLimits,
): EpochSourceWindow {
  const signatures = scan.table.signatureRows(limits.maxReportedRowsPerSource);
  const serverErrors = scan.table.serverErrorRows(limits.maxReportedRowsPerSource);
  return {
    id: spec.id,
    kind: spec.kind,
    status: scan.status,
    reasons: scan.reasons,
    stats: {
      filesRead: scan.counters.filesRead,
      filesSkippedBeforeEpoch: scan.counters.filesSkippedBeforeEpoch,
      bytesRead: scan.tally.bytes,
      recordsInEpoch: scan.counters.recordsInEpoch,
      recordsInWindow: scan.counters.recordsInWindow,
      untimestamped: scan.counters.untimestamped,
      unparsed: scan.counters.unparsed,
      oversizedLines: scan.tally.oversizedLines,
    },
    firstSeenInEpoch: instant(scan.table.firstSeenAt()),
    lastNewSignatureAt: instant(scan.table.lastNewSignatureAt()),
    daysClean: daysCleanOf(scan, bounds),
    overflow: {
      records: scan.table.overflowRecords,
      limit: limits.maxSignaturesPerSource,
    },
    signatures: signatures.rows,
    omittedSignatures: signatures.omitted,
    serverErrors: serverErrors.rows,
    omittedServerErrors: serverErrors.omitted,
  };
}

/** The window's number: the smallest over the sources, or `null` with the sources that could not give one. */
function overallDaysClean(sources: readonly EpochSourceWindow[]): {
  daysClean: number | null;
  daysCleanUnknown: string | null;
} {
  if (sources.length === 0)
    return { daysClean: null, daysCleanUnknown: 'no log source is declared' };
  const unasserted = sources.filter((source) => source.daysClean === null);
  if (unasserted.length > 0)
    return {
      daysClean: null,
      daysCleanUnknown: `not read in full: ${unasserted.map((source) => `${source.id} ${source.status}`).join(', ')}`,
    };
  const days = sources.flatMap((source) => source.daysClean ?? []);
  return { daysClean: Math.min(...days), daysCleanUnknown: null };
}

/**
 * One pass over each source's files, from the start of the epoch, folded into the window's
 * numbers. Sources are read one after another so that memory is one source's table at a time;
 * the time budget is shared by the whole run, the byte budget belongs to each source.
 * The result is refused, naming the source, if any of its text still carries personal data.
 */
export async function readEpochWindow(
  request: EpochWindowRequest,
): Promise<EpochWindowResult> {
  const bounds = boundsOf(request);
  const limits: EpochWindowLimits = { ...DEFAULT_EPOCH_WINDOW_LIMITS, ...request.limits };
  const budget = new ReadBudget(
    limits.maxBytesPerSource,
    limits.maxMillis,
    limits.maxLineBytes,
    request.signal,
  );
  const sources: EpochSourceWindow[] = [];
  for (const rawSpec of request.sources) {
    const spec = EpochSourceSpecSchema.parse(rawSpec);
    const scan = await scanSource(spec, bounds, limits, budget, request.readJournal);
    sources.push(describeSource(spec, scan, bounds, limits));
  }
  const result = EpochWindowResultSchema.parse({
    schema: EPOCH_WINDOW_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    epochStart: new Date(bounds.epochStart).toISOString(),
    windowFrom: new Date(bounds.windowFrom).toISOString(),
    to: new Date(bounds.to).toISOString(),
    limits,
    ...overallDaysClean(sources),
    sources,
  });
  assertNoRawPersonalData(result);
  return result;
}
