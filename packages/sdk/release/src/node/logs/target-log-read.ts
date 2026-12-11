import type { StageCapture } from '../../engine/command.ts';
import { parseLogSinceInstant } from '../../host-apps/log-query.ts';
import {
  DEFAULT_TARGET_LOG_BYTES,
  MAX_TARGET_LOG_BYTES,
  MAX_TARGET_LOG_LINES,
  MAX_TARGET_LOG_WAIT_MS,
  NODE_TARGET_LOG_PAGE_SCHEMA_ID,
  type NodeTargetLogLine,
  type NodeTargetLogPageWriter,
  NodeTargetLogPageWriterSchema,
  type NodeTargetLogReadInput,
  NodeTargetLogReadInputSchema,
} from './contract.ts';
import {
  decodeTargetLogCursor,
  encodeTargetLogCursor,
  type TargetLogBinding,
  targetLogBindingDigest,
} from './target-log-cursor.ts';
import {
  createDefaultTargetJournalQuery,
  type JournalJsonEntry,
  type QueryTargetJournal,
} from './target-log-journal.ts';
import {
  readFileTargetLogPage,
  resolveDeclaredTargetLogBinding,
} from './target-log-resolve.ts';

export interface ReadNodeTargetLogOptions {
  readonly catalogFile: string;
  readonly profileFile?: string;
  readonly systemdUnitDir?: string | null;
  readonly launchdAgentsDir?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly queryJournal?: QueryTargetJournal;
  readonly capture?: StageCapture;
  readonly pollIntervalMs?: number;
  readonly now?: () => Date;
  readonly signal?: AbortSignal;
}

function instantFromUsec(raw: string | null): string | null {
  if (raw === null || !/^\d{10,20}$/.test(raw)) return null;
  const ms = Number(BigInt(raw) / 1_000n);
  if (!Number.isSafeInteger(ms) || ms <= 0) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function truncateUtf8(
  text: string,
  maxBytes: number,
): { value: string; droppedBytes: number } {
  const full = Buffer.from(text, 'utf8');
  if (full.byteLength <= maxBytes) return { value: text, droppedBytes: 0 };
  const sliced = full.subarray(0, maxBytes).toString('utf8');
  return {
    value: sliced,
    droppedBytes: full.byteLength - Buffer.byteLength(sliced, 'utf8'),
  };
}

function applyByteBudget(
  entries: readonly JournalJsonEntry[],
  binding: TargetLogBinding,
  maxBytes: number,
): {
  lines: NodeTargetLogLine[];
  returnedBytes: number;
  omittedBytes: number;
} {
  const lines: NodeTargetLogLine[] = [];
  let returnedBytes = 0;
  let omittedBytes = 0;
  let budgetExhausted = false;

  for (const entry of entries) {
    const messageBytes = Buffer.byteLength(entry.message, 'utf8');
    if (budgetExhausted) {
      omittedBytes += messageBytes;
      continue;
    }
    if (returnedBytes + messageBytes > maxBytes) {
      if (lines.length === 0) {
        const { value, droppedBytes } = truncateUtf8(entry.message, maxBytes);
        const keptBytes = Buffer.byteLength(value, 'utf8');
        lines.push({
          cursor: encodeTargetLogCursor(entry.cursor, binding),
          at: instantFromUsec(entry.realtimeTimestampUsec),
          stream: entry.stream,
          priority: entry.priority,
          pid: entry.pid,
          message: value,
          truncated: true,
        });
        returnedBytes += keptBytes;
        omittedBytes += droppedBytes;
      } else {
        omittedBytes += messageBytes;
      }
      budgetExhausted = true;
      continue;
    }
    lines.push({
      cursor: encodeTargetLogCursor(entry.cursor, binding),
      at: instantFromUsec(entry.realtimeTimestampUsec),
      stream: entry.stream,
      priority: entry.priority,
      pid: entry.pid,
      message: entry.message,
      truncated: false,
    });
    returnedBytes += messageBytes;
  }

  return { lines, returnedBytes, omittedBytes };
}

function waitBriefly(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener('abort', done, { once: true });
  });
}

function filterJournalEntries(
  entries: readonly JournalJsonEntry[],
  match: string | undefined,
  sinceMs: number | undefined,
): JournalJsonEntry[] {
  return entries.filter((entry) => {
    if (match !== undefined && !entry.message.includes(match)) return false;
    if (sinceMs !== undefined && entry.realtimeTimestampUsec !== null) {
      const iso = instantFromUsec(entry.realtimeTimestampUsec);
      if (iso !== null && Date.parse(iso) < sinceMs) return false;
    }
    return true;
  });
}

/**
 * Reads logs for a declared DevKit target (`release`, `dev-stand`, or `quick-run`) using
 * stateless cursors (`tl1_...`), strictly refusing foreign/undeclared units as `not-found`.
 */
export async function readNodeTargetLog(
  rawInput: NodeTargetLogReadInput,
  options: ReadNodeTargetLogOptions,
): Promise<NodeTargetLogPageWriter> {
  const input = NodeTargetLogReadInputSchema.parse(rawInput);
  const now = options.now ?? (() => new Date());
  const resolved = await resolveDeclaredTargetLogBinding(input.target, {
    catalogFile: options.catalogFile,
    ...(options.profileFile !== undefined ? { profileFile: options.profileFile } : {}),
    ...(options.systemdUnitDir !== undefined
      ? { systemdUnitDir: options.systemdUnitDir }
      : {}),
    ...(options.launchdAgentsDir !== undefined
      ? { launchdAgentsDir: options.launchdAgentsDir }
      : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
  });
  if (resolved === null) {
    return NodeTargetLogPageWriterSchema.parse({
      schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
      status: 'not-found',
      unit: null,
      namespace: null,
      lines: [],
      olderCursor: null,
      newerCursor: null,
      returnedBytes: 0,
      omittedBytes: 0,
    });
  }

  const binding: TargetLogBinding = {
    unit: resolved.unit,
    namespace: resolved.namespace,
  };
  const limit = Math.min(Math.max(1, input.limit), MAX_TARGET_LOG_LINES);
  const maxBytes = Math.min(
    Math.max(1, input.maxBytes ?? DEFAULT_TARGET_LOG_BYTES),
    MAX_TARGET_LOG_BYTES,
  );
  const waitMs = Math.min(Math.max(0, input.waitMs), MAX_TARGET_LOG_WAIT_MS);
  const pollIntervalMs = Math.max(25, Math.min(options.pollIntervalMs ?? 250, 1_000));
  const match =
    input.match !== undefined && input.match.length > 0 ? input.match : undefined;
  const from = input.from ?? 'tail';
  const rawSince = input.since ?? (from !== 'tail' && from !== 'head' ? from : undefined);
  const sinceInstant =
    rawSince !== undefined ? parseLogSinceInstant(rawSince, now()) : null;
  const sinceIso = sinceInstant !== null ? sinceInstant.toISOString() : undefined;
  const sinceMs = sinceInstant !== null ? sinceInstant.getTime() : undefined;

  if (resolved.kind === 'file') {
    return readFileTargetLogPage({
      binding,
      logPath: resolved.logPath,
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      direction: input.direction,
      from: from === 'head' ? 'head' : 'tail',
      ...(sinceMs !== undefined ? { sinceMs } : {}),
      ...(match !== undefined ? { match } : {}),
      limit,
      maxBytes,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  }

  const queryJournal =
    options.queryJournal ?? createDefaultTargetJournalQuery(options.capture);

  if (input.cursor !== undefined) {
    const decoded = decodeTargetLogCursor(input.cursor);
    if (decoded === null) {
      return NodeTargetLogPageWriterSchema.parse({
        schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
        status: 'gap',
        unit: binding.unit,
        namespace: binding.namespace,
        lines: [],
        olderCursor: null,
        newerCursor: null,
        returnedBytes: 0,
        omittedBytes: 0,
        gap: { reason: 'cursor-lost', detail: 'cursor payload could not be decoded' },
      });
    }
    const expectedDigest = targetLogBindingDigest(binding);
    if (decoded.bindingDigest !== expectedDigest) {
      return NodeTargetLogPageWriterSchema.parse({
        schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
        status: 'gap',
        unit: binding.unit,
        namespace: binding.namespace,
        lines: [],
        olderCursor: null,
        newerCursor: null,
        returnedBytes: 0,
        omittedBytes: 0,
        gap: {
          reason: 'unit-rebound',
          detail: 'target unit or log namespace changed since cursor was issued',
        },
      });
    }

    const deadline = Date.now() + (input.direction === 'newer' ? waitMs : 0);
    while (true) {
      const response = await queryJournal({
        unit: binding.unit,
        namespace: binding.namespace,
        cursor: decoded.journalCursor,
        ...(sinceIso !== undefined ? { since: sinceIso } : {}),
        ...(match !== undefined ? { match } : {}),
        reverse: input.direction === 'older',
        lines: limit + 1,
        signal: options.signal,
      });
      if (response.status === 'cursor-lost') {
        return NodeTargetLogPageWriterSchema.parse({
          schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
          status: 'gap',
          unit: binding.unit,
          namespace: binding.namespace,
          lines: [],
          olderCursor: null,
          newerCursor: null,
          returnedBytes: 0,
          omittedBytes: 0,
          gap: { reason: 'cursor-lost', detail: response.detail.slice(0, 512) },
        });
      }
      const anchor = response.entries[0];
      if (anchor === undefined || anchor.cursor !== decoded.journalCursor) {
        return NodeTargetLogPageWriterSchema.parse({
          schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
          status: 'gap',
          unit: binding.unit,
          namespace: binding.namespace,
          lines: [],
          olderCursor: null,
          newerCursor: null,
          returnedBytes: 0,
          omittedBytes: 0,
          gap: {
            reason: 'journal-rotated',
            detail: 'anchor journal entry is no longer retained',
          },
        });
      }
      const afterAnchor = filterJournalEntries(
        response.entries.slice(1),
        match,
        sinceMs,
      ).slice(0, limit);
      if (afterAnchor.length === 0) {
        const remaining = deadline - Date.now();
        if (input.direction === 'newer' && remaining > 0 && !options.signal?.aborted) {
          await waitBriefly(Math.min(remaining, pollIntervalMs), options.signal);
          continue;
        }
        return NodeTargetLogPageWriterSchema.parse({
          schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
          status: 'idle',
          unit: binding.unit,
          namespace: binding.namespace,
          lines: [],
          olderCursor: input.cursor,
          newerCursor: input.cursor,
          returnedBytes: 0,
          omittedBytes: 0,
        });
      }
      const chronological =
        input.direction === 'older' ? [...afterAnchor].reverse() : afterAnchor;
      const budgeted = applyByteBudget(chronological, binding, maxBytes);
      return NodeTargetLogPageWriterSchema.parse({
        schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
        status: 'lines',
        unit: binding.unit,
        namespace: binding.namespace,
        lines: budgeted.lines,
        olderCursor: budgeted.lines[0]?.cursor ?? input.cursor,
        newerCursor: budgeted.lines.at(-1)?.cursor ?? input.cursor,
        returnedBytes: budgeted.returnedBytes,
        omittedBytes: budgeted.omittedBytes,
      });
    }
  }

  const reverse = from === 'tail';
  const response = await queryJournal({
    unit: binding.unit,
    namespace: binding.namespace,
    ...(sinceIso !== undefined ? { since: sinceIso } : {}),
    ...(match !== undefined ? { match } : {}),
    reverse,
    lines: limit,
    signal: options.signal,
  });
  if (response.status === 'cursor-lost') {
    return NodeTargetLogPageWriterSchema.parse({
      schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
      status: 'gap',
      unit: binding.unit,
      namespace: binding.namespace,
      lines: [],
      olderCursor: null,
      newerCursor: null,
      returnedBytes: 0,
      omittedBytes: 0,
      gap: { reason: 'cursor-lost', detail: response.detail.slice(0, 512) },
    });
  }
  const filteredEntries = filterJournalEntries(response.entries, match, sinceMs).slice(
    0,
    limit,
  );
  const chronological = reverse ? [...filteredEntries].reverse() : filteredEntries;
  const budgeted = applyByteBudget(chronological, binding, maxBytes);
  return NodeTargetLogPageWriterSchema.parse({
    schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
    status: budgeted.lines.length > 0 ? 'lines' : 'idle',
    unit: binding.unit,
    namespace: binding.namespace,
    lines: budgeted.lines,
    olderCursor: budgeted.lines[0]?.cursor ?? null,
    newerCursor: budgeted.lines.at(-1)?.cursor ?? null,
    returnedBytes: budgeted.returnedBytes,
    omittedBytes: budgeted.omittedBytes,
  });
}
