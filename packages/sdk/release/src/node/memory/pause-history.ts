import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import {
  BoundedFileReadError,
  readBoundedRegularBytes,
} from '../../../../src/bounded-file.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { lstatOrNullSync, orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import { RunProgressKindSchema } from '../../../../src/run-progress-contract.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { fileParseMemo } from '../../system/file-parse-memo.ts';
import { withKernelFileLock } from '../../system/kernel-file-lock.ts';

const PAUSE_HISTORY_FILE = 'history.jsonl';
const PAUSE_HISTORY_LOCK = '.history.lock';
const PAUSE_HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_PAUSE_HISTORY_ENTRIES = 1_024;
const MAX_PAUSE_HISTORY_BYTES = 4 * 1_024 * 1_024;

/** Default lookback window (24 hours) when reading stand pause history. */
export const DEFAULT_PAUSE_HISTORY_WINDOW_MS = 24 * 60 * 60 * 1_000;

/** How a paused stand left its pause hold or settlement check. */
export const NodeMemoryPauseOutcomeSchema = z.enum([
  'returned',
  'started-again',
  'left-down',
  'started-externally',
]);
export type NodeMemoryPauseOutcome = z.infer<typeof NodeMemoryPauseOutcomeSchema>;

const PauseHistoryStandSchema = z.strictObject({
  name: z.string().min(1),
  reason: z.string().nullable(),
});

/** One durable journal record describing a stand pause transition or recovery outcome. */
export const NodeMemoryPauseHistoryEntrySchema = z.strictObject({
  schema: z.literal('release-memory-pause-history/v1'),
  pid: z.int().positive(),
  admissionId: z.uuid().nullable(),
  label: z.string().min(1).nullable(),
  project: z.string().min(1).nullable(),
  kind: RunProgressKindSchema.nullable(),
  stands: z.array(PauseHistoryStandSchema).min(1),
  pausedAt: UtcInstantSchema,
  endedAt: UtcInstantSchema,
  interrupted: z.boolean(),
  outcome: NodeMemoryPauseOutcomeSchema,
  detail: z.string().min(1).nullable(),
});
export type NodeMemoryPauseHistoryEntry = z.infer<
  typeof NodeMemoryPauseHistoryEntrySchema
>;

/** Typed failure thrown when `history.jsonl` cannot be read or contains corrupt records. */
export class PauseHistoryReadError extends Error {
  constructor(
    readonly reason: 'records-unreadable' | 'record-invalid',
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'PauseHistoryReadError';
  }
}

async function readHistoryEntriesRaw(
  historyFile: string,
): Promise<NodeMemoryPauseHistoryEntry[]> {
  let metadata: ReturnType<typeof lstatOrNullSync>;
  try {
    metadata = lstatOrNullSync(historyFile);
  } catch (cause) {
    throw new PauseHistoryReadError(
      'records-unreadable',
      `cannot inspect ${historyFile}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  if (metadata === null) return [];
  if (!metadata.isFile()) {
    throw new PauseHistoryReadError(
      'records-unreadable',
      `${historyFile} is not a regular file`,
    );
  }
  let bytes: Buffer | null;
  try {
    bytes = await orNullWhenAbsent(() =>
      readBoundedRegularBytes(historyFile, MAX_PAUSE_HISTORY_BYTES, {
        sharedInode: true,
      }),
    );
  } catch (cause) {
    if (cause instanceof BoundedFileReadError) {
      throw new PauseHistoryReadError(
        'record-invalid',
        `${historyFile}: ${cause.message}`,
        { cause },
      );
    }
    throw new PauseHistoryReadError(
      'records-unreadable',
      `${historyFile}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  if (bytes === null) return [];
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new PauseHistoryReadError(
      'record-invalid',
      `${historyFile}: invalid UTF-8 (${cause instanceof Error ? cause.message : String(cause)})`,
      { cause },
    );
  }
  const entries: NodeMemoryPauseHistoryEntry[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? '';
    if (line.length === 0) continue;
    try {
      entries.push(NodeMemoryPauseHistoryEntrySchema.parse(JSON.parse(line)));
    } catch (cause) {
      throw new PauseHistoryReadError(
        'record-invalid',
        `${historyFile}:${index + 1}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  }
  return entries;
}

/**
 * The history as last parsed while its file is the same file: `appendPauseHistory` replaces it by
 * a rename. The read service parsed and validated the whole file, four hundred records, on every
 * snapshot and every run-place read, a sixth of its time.
 */
const parsedHistory = fileParseMemo<readonly NodeMemoryPauseHistoryEntry[]>();

function compareNewestFirst(
  left: NodeMemoryPauseHistoryEntry,
  right: NodeMemoryPauseHistoryEntry,
): number {
  return (
    right.endedAt.localeCompare(left.endedAt) ||
    right.pausedAt.localeCompare(left.pausedAt) ||
    right.pid - left.pid ||
    left.outcome.localeCompare(right.outcome)
  );
}

/**
 * Read pause history entries from `<records>/history.jsonl`, sorted newest-first by `endedAt`.
 * Missing history returns `[]`; permission errors, non-regular files or corrupt lines throw
 * `PauseHistoryReadError` so observers fail closed.
 */
export async function readPauseHistory(
  records: string,
  options: { nowMs?: number; windowMs?: number } = {},
): Promise<NodeMemoryPauseHistoryEntry[]> {
  const historyFile = path.join(records, PAUSE_HISTORY_FILE);
  const entries = await parsedHistory(historyFile, () =>
    readHistoryEntriesRaw(historyFile),
  );
  const nowMs = options.nowMs ?? Date.now();
  const windowMs = options.windowMs;
  const filtered =
    windowMs === undefined
      ? entries
      : entries.filter((entry) => Date.parse(entry.endedAt) >= nowMs - windowMs);
  return [...filtered].sort(compareNewestFirst);
}

/**
 * Append validated pause history entries under a kernel lock, pruning entries older than 7 days
 * and retaining at most 1,024 newest entries, written atomically with mode 0640.
 */
export async function appendPauseHistory(
  records: string,
  entries: readonly NodeMemoryPauseHistoryEntry[],
  options: { nowMs?: number } = {},
): Promise<void> {
  if (entries.length === 0) return;
  const validated = entries.map((entry) =>
    NodeMemoryPauseHistoryEntrySchema.parse(entry),
  );
  const dirMode = process.platform === 'linux' ? 0o2770 : 0o750;
  await mkdirExactMode(records, { mode: dirMode, recursive: true });
  const historyFile = path.join(records, PAUSE_HISTORY_FILE);
  const lockFile = path.join(records, PAUSE_HISTORY_LOCK);
  await withKernelFileLock(lockFile, async () => {
    const existing = await readHistoryEntriesRaw(historyFile);
    const nowMs = options.nowMs ?? Date.now();
    const cutoffMs = nowMs - PAUSE_HISTORY_RETENTION_MS;
    const combined = [...existing, ...validated]
      .filter((entry) => Date.parse(entry.endedAt) >= cutoffMs)
      .sort(
        (left, right) =>
          left.endedAt.localeCompare(right.endedAt) ||
          left.pausedAt.localeCompare(right.pausedAt) ||
          left.pid - right.pid ||
          left.outcome.localeCompare(right.outcome),
      );
    const kept =
      combined.length > MAX_PAUSE_HISTORY_ENTRIES
        ? combined.slice(-MAX_PAUSE_HISTORY_ENTRIES)
        : combined;
    const body =
      kept.length > 0 ? `${kept.map((entry) => JSON.stringify(entry)).join('\n')}\n` : '';
    await writeFileAtomic(historyFile, body, {
      mode: 0o640,
      durability: 'directory',
    });
  });
}

/**
 * Best-effort wrapper around `appendPauseHistory` for stand restore, recovery, and settlement.
 * A corrupt or unwritable `history.jsonl` must never block returning stands or clearing pause
 * records; observers (`readNodeMemoryPauses`) still fail closed when reading the journal.
 */
export async function tryAppendPauseHistory(
  records: string,
  entries: readonly NodeMemoryPauseHistoryEntry[],
  report: (line: string) => void,
  options: { nowMs?: number } = {},
): Promise<boolean> {
  try {
    await appendPauseHistory(records, entries, options);
    return true;
  } catch (error) {
    // tolerates: corrupt or unwritable pause history journal must not block stand restore, recovery, or settlement; reported to caller while observers fail closed.
    const detail = error instanceof Error ? error.message : String(error);
    report(`→ release memory: could not update pause history (${detail})`);
    return false;
  }
}
