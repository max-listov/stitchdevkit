import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';

/** Bounded tail window read from Codex JSONL fallbacks without loading multi-MB transcripts. */
const CODEX_FALLBACK_TAIL_BYTES = 512 * 1024;
/** Strict single segment accepted for Codex thread IDs (forbids `/`, `\`, `..`, whitespace and control chars). */
const CODEX_THREAD_ID_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
/** Matches versioned Codex SQLite state files (`state_5.sqlite`, `state_10.sqlite`), excluding `-wal`/`-shm`/`.bak`. */
const CODEX_STATE_DB_PATTERN = /^state_(\d+)\.sqlite$/;
/** Strict privacy allowlist: never read `threads.title`, `first_user_message` or `preview` (user prompts). */
const ALLOWED_THREADS_COLUMNS: readonly ('name' | 'model' | 'rollout_path')[] = [
  'name',
  'model',
  'rollout_path',
];

const CodexSessionIndexLineSchema = z.looseObject({
  id: z.string(),
  thread_name: z.string().nullable().optional(),
});

const CodexRolloutTurnContextSchema = z.looseObject({
  type: z.literal('turn_context'),
  payload: z.looseObject({
    model: z.string(),
  }),
});

const SqliteTableInfoColumnSchema = z.looseObject({
  name: z.string(),
});

export interface CodexThreadActorMetadata {
  title: string | null;
  model: string | null;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function sanitizeCodexField(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || hasControlCharacter(value)) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length <= max) return trimmed;
  const clamped = trimmed.slice(0, max).trim();
  return clamped.length === 0 ? null : clamped;
}

function sanitizeAbsolutePath(value: unknown): string | null {
  if (typeof value !== 'string' || hasControlCharacter(value)) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || !path.isAbsolute(trimmed)) return null;
  return trimmed;
}

function resolveCodexHome(
  env: Readonly<Record<string, string | undefined>>,
  allowDefaultHome: boolean,
): string | null {
  const explicitHome = sanitizeAbsolutePath(env.CODEX_HOME);
  if (explicitHome !== null) return explicitHome;
  const envHome = sanitizeAbsolutePath(env.HOME);
  if (envHome !== null) return path.join(envHome, '.codex');
  if (!allowDefaultHome) return null;
  try {
    const osHome = sanitizeAbsolutePath(os.homedir());
    return osHome === null ? null : path.join(osHome, '.codex');
  } catch {
    // tolerates: missing OS home directory degrades Codex enrichment fail-open to null
    return null;
  }
}

/**
 * Read the trailing lines of a regular non-symlink file within `CODEX_FALLBACK_TAIL_BYTES`.
 * Trims any partial leading line on raw bytes before UTF-8 decoding so multibyte sequences
 * never corrupt the first complete line.
 */
function readBoundedTailLines(filePath: string): string[] | null {
  const openFlags =
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, openFlags);
  } catch {
    // tolerates: absent, symlinked, FIFO or unreadable Codex metadata file degrades fail-open to null
    return null;
  }
  let rawBytes: Uint8Array;
  let readFromStart: boolean;
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size <= 0) return null;
    const windowSize = Math.min(stats.size, CODEX_FALLBACK_TAIL_BYTES);
    const start = stats.size > windowSize ? stats.size - windowSize - 1 : 0;
    const targetBytes = stats.size - start;
    readFromStart = start === 0;
    const buffer = Buffer.allocUnsafe(targetBytes);
    let offset = 0;
    while (offset < targetBytes) {
      const readNow = readSync(fd, buffer, offset, targetBytes - offset, start + offset);
      if (readNow <= 0) break;
      offset += readNow;
    }
    rawBytes = buffer.subarray(0, offset);
  } catch {
    // tolerates: I/O error while reading bounded Codex fallback tail degrades fail-open to null
    return null;
  } finally {
    closeSync(fd);
  }
  let bodyBytes = rawBytes;
  if (!readFromStart) {
    const firstNewline = bodyBytes.indexOf(0x0a);
    if (firstNewline === -1) return null;
    bodyBytes = bodyBytes.subarray(firstNewline + 1);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bodyBytes).split('\n');
}

async function selectLatestCodexStateDb(codexHome: string): Promise<string | null> {
  let entries: string[];
  try {
    entries = await readdir(codexHome);
  } catch {
    // tolerates: absent or unreadable CODEX_HOME directory degrades fail-open to null
    return null;
  }
  const candidates: Array<{ name: string; version: number }> = [];
  for (const name of entries) {
    const match = CODEX_STATE_DB_PATTERN.exec(name);
    if (match === null) continue;
    const version = Number(match[1]);
    if (!Number.isSafeInteger(version)) continue;
    candidates.push({ name, version });
  }
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => right.version - left.version);
  const newest = candidates[0];
  if (newest === undefined) return null;
  const dbPath = path.join(codexHome, newest.name);
  let dbStat: Awaited<ReturnType<typeof lstatOrNull>>;
  try {
    dbStat = await lstatOrNull(dbPath);
  } catch {
    // tolerates: unreadable SQLite file metadata degrades fail-open to null
    return null;
  }
  if (dbStat === null || !dbStat.isFile()) return null;
  for (const suffix of ['-wal', '-shm']) {
    let companionStat: Awaited<ReturnType<typeof lstatOrNull>>;
    try {
      companionStat = await lstatOrNull(`${dbPath}${suffix}`);
    } catch {
      // tolerates: unreadable WAL/SHM companion metadata refuses SQLite open fail-open
      return null;
    }
    if (companionStat !== null && !companionStat.isFile()) return null;
  }
  return dbPath;
}

async function readFromCodexStateSqlite(
  codexHome: string,
  threadId: string,
): Promise<{
  title: string | null;
  model: string | null;
  rolloutPath: string | null;
} | null> {
  const dbPath = await selectLatestCodexStateDb(codexHome);
  if (dbPath === null) return null;
  let sqliteModule: typeof import('bun:sqlite');
  try {
    // load-on-demand: bun:sqlite is absent outside Bun, and then the lookup falls back to the journals.
    sqliteModule = await loadOnDemand(() => import('bun:sqlite'));
  } catch {
    // tolerates: environments without bun:sqlite degrade Codex SQLite lookup fail-open to JSONL fallbacks
    return null;
  }
  let db: InstanceType<typeof sqliteModule.Database> | null = null;
  try {
    db = new sqliteModule.Database(dbPath, { readonly: true });
    db.run('PRAGMA busy_timeout = 50');
    db.run('PRAGMA query_only = ON');
    const rawColumns = db.query('PRAGMA table_info(threads)').all();
    const presentColumns = new Set<string>();
    for (const column of rawColumns) {
      const parsed = SqliteTableInfoColumnSchema.safeParse(column);
      if (parsed.success) presentColumns.add(parsed.data.name);
    }
    const selectedColumns = ALLOWED_THREADS_COLUMNS.filter((column) =>
      presentColumns.has(column),
    );
    if (selectedColumns.length === 0) return null;
    const row = db
      .query(`SELECT ${selectedColumns.join(', ')} FROM threads WHERE id = ?`)
      .get(threadId);
    if (typeof row !== 'object' || row === null) return null;
    const title = selectedColumns.includes('name')
      ? sanitizeCodexField(Reflect.get(row, 'name'), 160)
      : null;
    const model = selectedColumns.includes('model')
      ? sanitizeCodexField(Reflect.get(row, 'model'), 128)
      : null;
    const rolloutPath = selectedColumns.includes('rollout_path')
      ? sanitizeAbsolutePath(Reflect.get(row, 'rollout_path'))
      : null;
    return { title, model, rolloutPath };
  } catch {
    // tolerates: SQLITE_BUSY, SQLITE_CANTOPEN, corrupt DB or missing threads table degrades fail-open
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // tolerates: closing an already failed read-only SQLite handle never breaks actor resolution
    }
  }
}

function readTitleFromSessionIndex(codexHome: string, threadId: string): string | null {
  const lines = readBoundedTailLines(path.join(codexHome, 'session_index.jsonl'));
  if (lines === null) return null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? '';
    if (line.length === 0 || !line.includes(threadId)) continue;
    try {
      const parsed = CodexSessionIndexLineSchema.safeParse(JSON.parse(line));
      if (parsed.success && parsed.data.id === threadId) {
        return sanitizeCodexField(parsed.data.thread_name, 160);
      }
    } catch {
      // tolerates: malformed or truncated session_index.jsonl line is skipped while scanning backwards
    }
  }
  return null;
}

async function readModelFromRollout(
  codexHome: string,
  rolloutPath: string,
): Promise<string | null> {
  let realSessionsDir: string;
  let realRolloutPath: string;
  try {
    [realSessionsDir, realRolloutPath] = await Promise.all([
      realpath(path.join(codexHome, 'sessions')),
      realpath(rolloutPath),
    ]);
  } catch {
    // tolerates: absent sessions directory or rollout file degrades fail-open to model null
    return null;
  }
  const relative = path.relative(realSessionsDir, realRolloutPath);
  if (
    relative.length === 0 ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  const lines = readBoundedTailLines(rolloutPath);
  if (lines === null) return null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? '';
    if (line.length === 0 || !line.includes('"turn_context"')) continue;
    try {
      const parsed = CodexRolloutTurnContextSchema.safeParse(JSON.parse(line));
      if (parsed.success) {
        return sanitizeCodexField(parsed.data.payload.model, 128);
      }
    } catch {
      // tolerates: malformed or truncated rollout JSONL line is skipped while scanning backwards
    }
  }
  return null;
}

/**
 * Enrich missing `title` and `model` for a Codex thread from local `CODEX_HOME` state.
 *
 * Uses O(1) read-only PK lookup in the highest-numbered `state_<N>.sqlite` (strictly allowlisted
 * columns `name`, `model`, `rollout_path` — never prompt columns), then bounded ≤ 512 KiB tail
 * fallbacks in `session_index.jsonl` and `rollout_path` (strictly inside `<CODEX_HOME>/sessions`).
 * Short-circuits with zero I/O when neither `title` nor `model` is needed.
 */
export async function readCodexThreadActorMetadata(input: {
  env: Readonly<Record<string, string | undefined>>;
  threadId: string | null;
  allowDefaultHome: boolean;
  needTitle: boolean;
  needModel: boolean;
}): Promise<CodexThreadActorMetadata> {
  if (
    (!input.needTitle && !input.needModel) ||
    input.threadId === null ||
    !CODEX_THREAD_ID_SEGMENT.test(input.threadId)
  ) {
    return { title: null, model: null };
  }
  const codexHome = resolveCodexHome(input.env, input.allowDefaultHome);
  if (codexHome === null) return { title: null, model: null };

  const sqlite = await readFromCodexStateSqlite(codexHome, input.threadId);
  let title = input.needTitle ? (sqlite?.title ?? null) : null;
  let model = input.needModel ? (sqlite?.model ?? null) : null;

  if (input.needTitle && title === null) {
    title = readTitleFromSessionIndex(codexHome, input.threadId);
  }
  if (input.needModel && model === null && sqlite?.rolloutPath != null) {
    model = await readModelFromRollout(codexHome, sqlite.rolloutPath);
  }
  return { title, model };
}
