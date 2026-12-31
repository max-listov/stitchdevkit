import { constants } from 'node:fs';
import { appendFile, chmod, open, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { orNullWhenAbsent } from './fs-presence.ts';
import { parseJsonOrNull } from './json-text.ts';
import {
  type RunChange,
  RunChangeSchema,
  type RunChangesPage,
} from './run-change-contract.ts';
import type { RunProgressVisibility } from './run-progress-contract.ts';
import { runProgressModes } from './run-progress-files.ts';
import { isHostRunProgressRoot, refusesRealNodeRoot } from './run-progress-store.ts';
import type { RunTime } from './run-times.ts';

/*
 * What happens to the runs of a node, in the order it was written: one line for each change, in a file for
 * each day. The history answers how a run ended to whoever asks for it; this tells it, and a reader goes on
 * from where it stopped. The files are only appended to and leave whole, so a place in one stays that place.
 */
const CHANGES_DIRECTORY = path.join('history', 'run-changes');
const KEPT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1_000;
const FILE_NAME = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const CURSOR = /^\d{4}-\d{2}-\d{2}:\d+(?:,\d{4}-\d{2}-\d{2}:\d+)?$/;
const PIECE_BYTES = 1_048_576;
const NEWLINE = 0x0a;

/** How far one day has been read. */
interface Position {
  readonly day: string;
  readonly offset: number;
}

const dayOf = (at: Date): string => at.toISOString().slice(0, 10);

export function runChangesDirectory(root: string): string {
  return path.join(root, CHANGES_DIRECTORY);
}

const fileOf = (root: string, day: string): string =>
  path.join(runChangesDirectory(root), `${day}.jsonl`);

async function keptDays(root: string): Promise<string[]> {
  const names = (await orNullWhenAbsent(() => readdir(runChangesDirectory(root)))) ?? [];
  return names
    .filter((name) => FILE_NAME.test(name))
    .map((name) => name.slice(0, -'.jsonl'.length))
    .sort();
}

/** What a change says of the run itself. */
export type ChangedRun = Pick<
  RunTime,
  'id' | 'parentId' | 'label' | 'project' | 'kind' | 'task' | 'cwd'
>;

export const changedRun = (run: ChangedRun, at = new Date()) => ({
  schema: 'run-change/v1' as const,
  id: run.id,
  at: at.toISOString(),
  parentId: run.parentId,
  label: run.label,
  project: run.project,
  kind: run.kind,
  task: run.task,
  cwd: run.cwd,
});

/** One `append` writes the whole line, so two runs that change together both stand in the file. */
export async function appendRunChange(
  root: string,
  change: RunChange,
  visibility: RunProgressVisibility,
): Promise<void> {
  if (refusesRealNodeRoot() && (await isHostRunProgressRoot(root))) return;
  const line = `${JSON.stringify(RunChangeSchema.parse(change))}\n`;
  const today = dayOf(new Date(change.at));
  const file = fileOf(root, today);
  const modes = runProgressModes(visibility);
  const mode = visibility === 'group' ? 0o660 : modes.file;
  const isFresh = (await orNullWhenAbsent(() => stat(file))) === null;
  if (isFresh)
    await mkdirExactMode(path.dirname(file), { mode: modes.directory, recursive: true });
  await appendFile(file, line, { mode });
  if (!isFresh) return;
  await chmod(file, mode);
  const oldest = dayOf(new Date(Date.parse(today) - KEPT_DAYS * DAY_MS));
  for (const day of await keptDays(root))
    if (day < oldest) await orNullWhenAbsent(() => unlink(fileOf(root, day)));
}

/** The whole lines from `offset` on, of at most one piece; a line that is still being written is left. */
async function readPiece(
  file: string,
  offset: number,
): Promise<{ bytes: Buffer; size: number } | null> {
  const handle = await orNullWhenAbsent(() =>
    open(file, constants.O_RDONLY | constants.O_NOFOLLOW),
  );
  if (handle === null) return null;
  try {
    const { size } = await handle.stat();
    const piece = Buffer.alloc(Math.max(0, Math.min(PIECE_BYTES, size - offset)));
    const { bytesRead } = await handle.read(piece, 0, piece.byteLength, offset);
    const read = piece.subarray(0, bytesRead);
    return { bytes: read.subarray(0, read.lastIndexOf(NEWLINE) + 1), size };
  } finally {
    await handle.close();
  }
}

const cursorOf = (positions: readonly Position[]): string =>
  positions
    .slice(-2)
    .map(({ day, offset }) => `${day}:${offset}`)
    .join(',');

function positionsOf(cursor: string): Position[] {
  if (!CURSOR.test(cursor)) throw new Error(`run-changes-cursor-invalid: ${cursor}`);
  return cursor.split(',').map((position) => {
    const [day = '', offset = ''] = position.split(':');
    return { day, offset: Number(offset) };
  });
}

/** These days and today, which a machine without runs has no file for: a cursor must not grow old there. */
const withToday = (days: readonly string[], now: Date): string[] =>
  [...new Set([...days, dayOf(now)])].sort();

/** The end of the journal. The day before is in it too: a line begun before midnight may be written after it. */
async function headOf(root: string, now: Date): Promise<string> {
  const positions: Position[] = [];
  for (const day of withToday(await keptDays(root), now).slice(-2)) {
    const size = (await orNullWhenAbsent(() => stat(fileOf(root, day))))?.size ?? 0;
    const from = Math.max(0, size - PIECE_BYTES);
    const tail = await readPiece(fileOf(root, day), from);
    positions.push({ day, offset: from + (tail?.bytes.byteLength ?? 0) });
  }
  return cursorOf(positions);
}

/** Whether the files still have what follows these positions. */
async function isKept(
  root: string,
  positions: readonly Position[],
  now: Date,
): Promise<boolean> {
  const oldest = dayOf(new Date(Date.parse(dayOf(now)) - KEPT_DAYS * DAY_MS));
  if ((positions.at(-1)?.day ?? '') < oldest) return false;
  for (const { day, offset } of positions) {
    if (offset === 0 || day < oldest) continue;
    const file = await orNullWhenAbsent(() => stat(fileOf(root, day)));
    if (file === null || file.size < offset) return false;
  }
  return true;
}

/** The changes after a cursor, oldest first; without one, the end of the journal and no changes. */
export async function readRunChanges(
  root: string,
  asked: { after: string | null; limit: number; now?: Date },
): Promise<RunChangesPage> {
  const now = asked.now ?? new Date();
  if (asked.after === null)
    return {
      status: 'ok',
      changes: [],
      cursor: await headOf(root, now),
      more: false,
      unreadable: 0,
    };
  const known = positionsOf(asked.after);
  if (!(await isKept(root, known, now)))
    return { status: 'expired', cursor: await headOf(root, now) };
  const last = known.at(-1)?.day ?? '';
  const waiting = [
    ...known,
    ...withToday(await keptDays(root), now)
      .filter((day) => day > last)
      .map((day) => ({ day, offset: 0 })),
  ];
  const read: Position[] = [];
  const changes: RunChange[] = [];
  let unreadable = 0;
  for (const { day, offset: from } of waiting) {
    let offset = from;
    for (;;) {
      const piece = await readPiece(fileOf(root, day), offset);
      if (piece === null || piece.bytes.byteLength === 0) break;
      let start = 0;
      while (start < piece.bytes.byteLength && changes.length < asked.limit) {
        const end = piece.bytes.indexOf(NEWLINE, start) + 1;
        const change = RunChangeSchema.safeParse(
          parseJsonOrNull(piece.bytes.toString('utf8', start, end)),
        );
        if (change.success) changes.push(change.data);
        else unreadable += 1;
        start = end;
      }
      offset += start;
      if (changes.length >= asked.limit)
        return {
          status: 'ok',
          changes,
          cursor: cursorOf([...read, { day, offset }]),
          more: offset < piece.size || day !== waiting.at(-1)?.day,
          unreadable,
        };
    }
    read.push({ day, offset });
  }
  return { status: 'ok', changes, cursor: cursorOf(read), more: false, unreadable };
}

/** The changes of one run since a moment, for whoever has to know whether its end was told already. */
export async function changesOfRun(
  root: string,
  id: string,
  since: Date,
): Promise<RunChange['type'][]> {
  const from = dayOf(new Date(since.getTime() - DAY_MS));
  const types: RunChange['type'][] = [];
  for (const day of await keptDays(root)) {
    if (day < from) continue;
    let offset = 0;
    for (;;) {
      const piece = await readPiece(fileOf(root, day), offset);
      if (piece === null || piece.bytes.byteLength === 0) break;
      offset += piece.bytes.byteLength;
      if (!piece.bytes.includes(id)) continue;
      for (const line of piece.bytes.toString('utf8').split('\n')) {
        if (!line.includes(id)) continue;
        const change = RunChangeSchema.safeParse(parseJsonOrNull(line));
        if (change.success && change.data.id === id) types.push(change.data.type);
      }
    }
  }
  return types;
}

/** Tell how a kept run ended; `status` is `null` when nobody can say it. */
export async function appendRunEnd(
  root: string,
  run: Omit<RunTime, 'status'> & { status: RunTime['status'] | null },
  visibility: RunProgressVisibility,
): Promise<void> {
  await appendRunChange(
    root,
    {
      ...changedRun(run),
      type: 'finished',
      status: run.status,
      failedStep: run.failedStep,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationMs: run.durationMs,
    },
    visibility,
  );
}
