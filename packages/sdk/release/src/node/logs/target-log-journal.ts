import { z } from 'zod';
import {
  runStageCommand,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../../engine/command.ts';
import { MAX_TARGET_LOG_BYTES } from './contract.ts';

export interface JournalJsonEntry {
  readonly cursor: string;
  readonly realtimeTimestampUsec: string | null;
  readonly stream: 'stdout' | 'stderr' | 'journal' | 'unknown';
  readonly priority: number | null;
  readonly pid: number | null;
  readonly message: string;
}

export interface TargetLogJournalQuery {
  readonly unit: string;
  readonly namespace: string | null;
  readonly cursor?: string;
  readonly since?: string;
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
    const parsedRecord = z.record(z.string(), z.unknown()).safeParse(parsed);
    if (!parsedRecord.success) continue;
    const record = parsedRecord.data;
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

export function createDefaultTargetJournalQuery(
  capture: StageCapture = runStageCommand,
): QueryTargetJournal {
  return async (query) => {
    const args = [
      ...(query.namespace ? [`--namespace=${query.namespace}`] : []),
      '--unit',
      query.unit,
      '--no-pager',
      '--output=json',
      ...(query.reverse ? ['--reverse'] : []),
      ...(query.cursor ? [`--cursor=${query.cursor}`] : []),
      ...(query.since ? [`--since=${query.since}`] : []),
      '--lines',
      String(query.lines),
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
        capture: { maxBytes: MAX_TARGET_LOG_BYTES * 2 },
        exit: 'judge',
      },
    });
    if (result.exitCode !== 0) {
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
    return { status: 'ok', entries: parseJournalJsonLines(result.stdout) };
  };
}
