import { isPlainRecord } from '../../../../src/consumer-manifest-discovery.ts';
import {
  runStageCommand,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../../engine/command.ts';
import {
  isJournalctlEmptyNamespaceExit,
  isJournalctlNoMatchExit,
} from '../../foreign-text/journalctl.ts';
import {
  formatJournalctlSinceUtc,
  journalctlMatchArgs,
  parseLogSinceInstant,
} from '../../host-apps/log-query.ts';
import { MAX_TARGET_LOG_BYTES } from './contract.ts';

export interface JournalJsonEntry {
  readonly cursor: string;
  readonly realtimeTimestampUsec: string | null;
  readonly stream: 'stdout' | 'stderr' | 'journal' | 'unknown';
  readonly priority: number | null;
  readonly pid: number | null;
  readonly message: string;
}

interface TargetLogJournalQuery {
  readonly unit: string;
  readonly namespace: string | null;
  readonly cursor?: string;
  readonly since?: string;
  readonly match?: string;
  /** Newest first, from the end of the window; otherwise oldest first, from its beginning. */
  readonly reverse: boolean;
  readonly lines: number;
  readonly signal?: AbortSignal;
}

export type QueryTargetJournal = (
  query: TargetLogJournalQuery,
) => Promise<
  | { status: 'ok'; entries: JournalJsonEntry[] }
  | { status: 'cursor-lost'; detail: string }
>;

function decodeJournalMessage(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && raw.every((byte) => typeof byte === 'number')) {
    return new TextDecoder('utf-8', { fatal: false }).decode(Uint8Array.from(raw));
  }
  return '';
}

function journalEntryStream(record: Record<string, unknown>): JournalJsonEntry['stream'] {
  const transport = record._TRANSPORT;
  if (transport === 'stdout') {
    const priority = Number(record.PRIORITY);
    if (Number.isInteger(priority) && priority <= 3) return 'stderr';
    return 'stdout';
  }
  if (transport === 'journal' || transport === 'syslog') return 'journal';
  return 'unknown';
}

function parseJournalJsonLines(stdout: string): JournalJsonEntry[] {
  const entries: JournalJsonEntry[] = [];
  for (const rawLine of stdout.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // tolerates: malformed non-JSON line from journalctl is skipped rather than crashing the page.
      continue;
    }
    if (!isPlainRecord(parsed)) continue;
    const record = parsed;
    const cursor = typeof record.__CURSOR === 'string' ? record.__CURSOR : null;
    if (cursor === null || cursor.length === 0) continue;
    const rawTs =
      typeof record.__REALTIME_TIMESTAMP === 'string'
        ? record.__REALTIME_TIMESTAMP
        : null;
    const rawPriority =
      typeof record.PRIORITY === 'string' || typeof record.PRIORITY === 'number'
        ? Number(record.PRIORITY)
        : Number.NaN;
    const rawPid =
      typeof record._PID === 'string' || typeof record._PID === 'number'
        ? Number(record._PID)
        : Number.NaN;
    entries.push({
      cursor,
      realtimeTimestampUsec: rawTs,
      stream: journalEntryStream(record),
      priority:
        Number.isInteger(rawPriority) && rawPriority >= 0 && rawPriority <= 7
          ? rawPriority
          : null,
      pid: Number.isSafeInteger(rawPid) && rawPid >= 0 ? rawPid : null,
      message: decodeJournalMessage(record.MESSAGE),
    });
  }
  return entries;
}

function parseJournalEntryTimeMs(raw: string | null): number | null {
  if (raw === null || !/^\d{10,20}$/u.test(raw)) return null;
  const ms = Number(BigInt(raw) / 1_000n);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

export function createDefaultTargetJournalQuery(
  capture: StageCapture = runStageCommand,
): QueryTargetJournal {
  return async (query) => {
    const sinceInstant =
      query.since !== undefined ? parseLogSinceInstant(query.since) : null;
    const sinceMs = sinceInstant !== null ? sinceInstant.getTime() : undefined;
    const formattedSince =
      sinceInstant !== null ? formatJournalctlSinceUtc(sinceInstant) : query.since;
    const match =
      query.match !== undefined && query.match.length > 0 ? query.match : undefined;
    /*
     * journalctl refuses `--since=` when `--cursor=` is also passed. Anchor on `--cursor=`
     * and enforce the `since` window as a post-filter while keeping entry[0] intact for anchor checks.
     */
    /* A window is searched by journalctl itself; a page from a cursor keeps its anchor and is filtered here. */
    const grep = match !== undefined && query.cursor === undefined;
    const hasPostFilter =
      (match !== undefined && !grep) ||
      (query.cursor !== undefined && sinceMs !== undefined);
    const scanLines = hasPostFilter
      ? Math.max(query.lines, 5_000)
      : Math.max(1, query.lines);
    /*
     * `--lines N` alone means the last N entries of a window, so a read from its beginning asks for
     * `+N`. A cursor is a beginning by itself, and journalctl counts from it either way.
     */
    const fromBeginning = !query.reverse && query.cursor === undefined;
    const args = [
      ...(query.namespace ? [`--namespace=${query.namespace}`] : []),
      '--unit',
      query.unit,
      '--no-pager',
      '--output=json',
      // A page reads six fields of an entry; the rest of journald's JSON was parsed for nothing.
      '--output-fields=MESSAGE,PRIORITY,_PID,_TRANSPORT',
      ...(query.reverse ? ['--reverse'] : []),
      ...(query.cursor ? [`--cursor=${query.cursor}`] : []),
      ...(!query.cursor && formattedSince ? [`--since=${formattedSince}`] : []),
      ...(grep && match !== undefined ? journalctlMatchArgs(match) : []),
      '--lines',
      `${fromBeginning ? '+' : ''}${scanLines}`,
    ];
    const result = await capture({
      command: 'journalctl',
      args,
      cwd: '/',
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: Math.min(STAGE_QUERY_TIMEOUT_MS, 10_000),
      signal: query.signal,
      output: {
        capture: {
          maxBytes: hasPostFilter ? MAX_TARGET_LOG_BYTES * 8 : MAX_TARGET_LOG_BYTES * 4,
          trim: false,
        },
        exit: 'judge',
      },
    });
    if (result.exitCode !== 0 && !(grep && isJournalctlNoMatchExit(result))) {
      if (query.namespace && isJournalctlEmptyNamespaceExit(result)) {
        return { status: 'ok', entries: [] };
      }
      if (query.cursor !== undefined) {
        return {
          status: 'cursor-lost',
          detail: result.stderr.trim() || `journalctl exited ${result.exitCode}`,
        };
      }
      throw new Error(
        `journalctl failed with exit code ${result.exitCode}: ${result.stderr.trim()}`,
      );
    }
    const parsed = parseJournalJsonLines(result.stdout);
    if (!hasPostFilter) {
      return { status: 'ok', entries: parsed };
    }
    const entryMatches = (entry: JournalJsonEntry): boolean => {
      if (match !== undefined && !entry.message.includes(match)) return false;
      if (sinceMs !== undefined) {
        const entryMs = parseJournalEntryTimeMs(entry.realtimeTimestampUsec);
        if (entryMs !== null && entryMs < sinceMs) return false;
      }
      return true;
    };
    if (query.cursor !== undefined) {
      const anchor = parsed[0];
      const rest = parsed
        .slice(1)
        .filter(entryMatches)
        .slice(0, Math.max(0, query.lines - 1));
      return { status: 'ok', entries: anchor ? [anchor, ...rest] : rest };
    }
    const filtered = parsed.filter(entryMatches).slice(0, query.lines);
    return { status: 'ok', entries: filtered };
  };
}
