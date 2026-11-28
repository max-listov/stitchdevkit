import path from 'node:path';
import { readTextOrNull, statOrNull } from '../../src/fs-presence.ts';
import { gitQuery } from './git-query.ts';
import { inSkippedDirectory } from './semantic-policy.ts';

/** A listing is one path per changed file; 64 MiB covers hundreds of thousands of them. */
const MAX_GIT_LIST_BYTES = 64 * 1024 * 1024;
/** One side of one file the detector reads and parses; a larger file is named, not read. */
export const MAX_DIFF_FILE_BYTES = 16 * 1024 * 1024;
/** What one `cat-file --batch` answers at most; the blobs of a larger diff are asked in several. */
const MAX_BATCH_BYTES = 64 * 1024 * 1024;

/** One changed path of the working tree against `HEAD`, relative to the inspected root. */
export interface DiffEntry {
  kind: 'added' | 'modified' | 'deleted' | 'renamed';
  beforePath: string | null;
  afterPath: string | null;
}

/** One side of a file as the detector can read it. */
export type DiffSide =
  | { kind: 'text'; text: string }
  | { kind: 'absent' }
  | { kind: 'over-budget'; bytes: number }
  | { kind: 'unreadable'; reason: string };

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function parseNameStatusZ(text: string): DiffEntry[] {
  const tokens = text.split('\0');
  const entries: DiffEntry[] = [];
  let index = 0;
  while (index < tokens.length) {
    const status = tokens[index];
    if (status === undefined || status.length === 0) {
      index++;
      continue;
    }
    const kind = status[0];
    if (kind === 'R' || kind === 'C') {
      const beforePath = tokens[index + 1];
      const afterPath = tokens[index + 2];
      index += 3;
      if (beforePath && afterPath)
        entries.push({
          kind: kind === 'R' ? 'renamed' : 'added',
          beforePath: kind === 'R' ? beforePath : null,
          afterPath,
        });
      continue;
    }
    const filePath = tokens[index + 1];
    index += 2;
    if (!filePath) continue;
    if (kind === 'D')
      entries.push({ kind: 'deleted', beforePath: filePath, afterPath: null });
    else if (kind === 'A')
      entries.push({ kind: 'added', beforePath: null, afterPath: filePath });
    else entries.push({ kind: 'modified', beforePath: filePath, afterPath: filePath });
  }
  return entries;
}

function query(root: string, args: string[], what: string): Promise<Uint8Array> {
  return gitQuery(root, args, MAX_GIT_LIST_BYTES).then((bytes) => {
    if (bytes === null) throw new Error(`git ${what} did not answer in ${root}`);
    return bytes;
  });
}

function outsideSkippedDirectories(entry: DiffEntry): boolean {
  const paths = [entry.beforePath, entry.afterPath].filter((item) => item !== null);
  return paths.every((item) => !inSkippedDirectory(item));
}

/**
 * Every change of the working tree against `HEAD` under `root`: what `git diff -M` reports (staged
 * and unstaged, renames paired) and the untracked files Git does not ignore, outside the
 * directories no scan reads (`node_modules`, `dist`, `build`, `.next`, `generated`).
 *
 * A listing Git refuses to give is a failure of the detector, raised to its caller, never an
 * empty diff: "nothing changed" is an answer only Git can give.
 */
export async function listDiffEntries(root: string): Promise<DiffEntry[]> {
  const entries = parseNameStatusZ(
    decode(
      await query(
        root,
        ['diff', '--relative', '-M', '--name-status', '-z', 'HEAD'],
        'diff',
      ),
    ),
  );
  const listed = new Set(entries.flatMap((entry) => entry.afterPath ?? []));
  const untracked = decode(
    await query(root, ['ls-files', '--others', '--exclude-standard', '-z'], 'ls-files'),
  )
    .split('\0')
    .filter((entry) => entry.length > 0 && !listed.has(entry));
  for (const afterPath of untracked)
    entries.push({ kind: 'added', beforePath: null, afterPath });
  return entries
    .filter(outsideSkippedDirectories)
    .sort((left, right) =>
      (left.afterPath ?? left.beforePath ?? '').localeCompare(
        right.afterPath ?? right.beforePath ?? '',
      ),
    );
}

/** The path of `root` inside its repository, which `HEAD:<path>` names blobs by. */
export async function repositoryPrefix(root: string): Promise<string> {
  return decode(await query(root, ['rev-parse', '--show-prefix'], 'rev-parse')).trim();
}

/** The working-tree side of a file, refused by size before it is read. */
export async function readWorkingSide(root: string, relative: string): Promise<DiffSide> {
  const absolute = path.resolve(root, relative);
  const stats = await statOrNull(absolute);
  if (stats === null || !stats.isFile()) return { kind: 'absent' };
  if (stats.size > MAX_DIFF_FILE_BYTES) return { kind: 'over-budget', bytes: stats.size };
  const text = await readTextOrNull(absolute);
  return text === null ? { kind: 'absent' } : { kind: 'text', text };
}

interface BlobInfo {
  path: string;
  oid: string;
  size: number;
}

function parseBatchCheck(
  text: string,
  paths: readonly string[],
): { blobs: BlobInfo[]; sides: Map<string, DiffSide> } {
  const lines = text.split('\n');
  const blobs: BlobInfo[] = [];
  const sides = new Map<string, DiffSide>();
  paths.forEach((file, index) => {
    const fields = (lines[index] ?? '').split(' ');
    const [oid, type, size] = fields;
    if (
      fields.length === 3 &&
      type === 'blob' &&
      oid !== undefined &&
      size !== undefined
    ) {
      const bytes = Number(size);
      if (bytes > MAX_DIFF_FILE_BYTES) sides.set(file, { kind: 'over-budget', bytes });
      else blobs.push({ path: file, oid, size: bytes });
    } else if (fields.at(-1) === 'missing') {
      sides.set(file, { kind: 'absent' });
    } else {
      sides.set(file, {
        kind: 'unreadable',
        reason: `git cat-file answered "${lines[index] ?? ''}"`,
      });
    }
  });
  return { blobs, sides };
}

/** Cuts a `cat-file --batch` reply by the sizes its headers state, never by searching the content. */
function readBatch(
  bytes: Uint8Array,
  blobs: readonly BlobInfo[],
  sides: Map<string, DiffSide>,
) {
  let offset = 0;
  for (const [index, blob] of blobs.entries()) {
    const headerEnd = bytes.indexOf(0x0a, offset);
    const header = headerEnd < 0 ? '' : decode(bytes.subarray(offset, headerEnd));
    if (header !== `${blob.oid} blob ${blob.size}`) {
      /* A reply out of step with its request says nothing reliable about the blobs after it. */
      for (const unread of blobs.slice(index))
        sides.set(unread.path, {
          kind: 'unreadable',
          reason: `git cat-file answered "${header}" where ${blob.oid} was asked`,
        });
      return;
    }
    const start = headerEnd + 1;
    sides.set(blob.path, {
      kind: 'text',
      text: decode(bytes.subarray(start, start + blob.size)),
    });
    offset = start + blob.size + 1;
  }
}

function batches(blobs: readonly BlobInfo[]): BlobInfo[][] {
  const groups: BlobInfo[][] = [];
  let current: BlobInfo[] = [];
  let bytes = 0;
  for (const blob of blobs) {
    const cost = blob.size + blob.oid.length + 32;
    if (current.length > 0 && bytes + cost > MAX_BATCH_BYTES) {
      groups.push(current);
      current = [];
      bytes = 0;
    }
    current.push(blob);
    bytes += cost;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/**
 * The `HEAD` side of each path, asked in two batched `git cat-file` calls instead of one `git show`
 * per file: the sizes first, so a blob over the budget is named and never read, then the contents
 * of the rest. A path Git cannot be asked about on one line (it holds a newline) is unreadable.
 */
export async function readHeadSides(
  root: string,
  prefix: string,
  paths: readonly string[],
): Promise<Map<string, DiffSide>> {
  const sides = new Map<string, DiffSide>();
  const askable = paths.filter((file) => {
    if (!file.includes('\n')) return true;
    sides.set(file, { kind: 'unreadable', reason: 'its path holds a newline' });
    return false;
  });
  if (askable.length === 0) return sides;
  const request = askable.map((file) => `HEAD:${prefix}${file}\n`).join('');
  const checked = await gitQuery(
    root,
    ['cat-file', '--batch-check'],
    MAX_GIT_LIST_BYTES,
    new TextEncoder().encode(request),
  );
  if (checked === null)
    throw new Error(`git cat-file --batch-check did not answer in ${root}`);
  const { blobs, sides: checkedSides } = parseBatchCheck(decode(checked), askable);
  for (const [file, side] of checkedSides) sides.set(file, side);
  for (const group of batches(blobs)) {
    const reply = await gitQuery(
      root,
      ['cat-file', '--batch'],
      MAX_BATCH_BYTES + group.length * 128,
      new TextEncoder().encode(group.map((blob) => `${blob.oid}\n`).join('')),
    );
    if (reply === null) throw new Error(`git cat-file --batch did not answer in ${root}`);
    readBatch(reply, group, sides);
  }
  return sides;
}
