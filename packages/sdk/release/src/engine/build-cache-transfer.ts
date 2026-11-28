import {
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../src/index.ts';

/** How the bytes of a cache reached their place, and how many of them there were. */
export interface CacheTransfer {
  /** `linked`: no file was written; `copied`: at least one file was. */
  transfer: 'linked' | 'copied';
  files: number;
  bytes: number;
  /**
   * Of those, the files the cache declares its build writes in place: copied whatever `transfer`
   * says, and counted apart so `linked` still means no other file was written. Absent when the
   * cache declares none.
   */
  inPlace?: { files: number; bytes: number };
}

/** Which files of a cache, by path relative to its root, its build writes where they lie. */
export type WrittenInPlace = (relative: string) => boolean;

/** The files a cache declares written in place, as a test of a relative path; null when it declares none. */
export function writtenInPlaceOf(
  patterns: readonly string[] | undefined,
): WrittenInPlace | null {
  if (patterns === undefined || patterns.length === 0) return null;
  const globs = patterns.map((pattern) => new Bun.Glob(pattern));
  return (relative) =>
    globs.some((glob) => glob.match(relative.split(path.sep).join('/')));
}

/** Relative path, size in bytes, modification time in nanoseconds. */
const ManifestRowSchema = z.tuple([
  z.string(),
  z.number().int().nonnegative(),
  z.string(),
]);

const CacheEntriesSchema = z.object({
  schema: z.literal('build-cache-entries/v1'),
  /** What each saved entry of the cache held when it was saved, by the entry's name. */
  entries: z.record(z.string(), z.array(ManifestRowSchema)),
});

type ManifestRow = z.infer<typeof ManifestRowSchema>;

/**
 * The one file a cache root holds beside its entries: what each entry held when it was saved.
 * It is the root's own bookkeeping, named so that the inventory of the root knows it.
 */
export const BUILD_CACHE_ENTRIES_FILE = '.build-cache-entries.json';

/**
 * Every file and link under `root`, as the manifest names it, in path order. A cache may be one
 * file instead of a directory; it is then the one row, named by the empty path.
 */
async function describeTree(root: string): Promise<ManifestRow[]> {
  const rows: ManifestRow[] = [];
  const whole = await lstat(root, { bigint: true });
  if (!whole.isDirectory()) return [['', Number(whole.size), whole.mtimeNs.toString()]];
  const walk = async (relative: string): Promise<void> => {
    const entries = await readdir(path.join(root, relative), { withFileTypes: true });
    for (const entry of entries) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) {
        await walk(child);
        continue;
      }
      const facts = await lstat(path.join(root, child), { bigint: true });
      rows.push([child, Number(facts.size), facts.mtimeNs.toString()]);
    }
  };
  await walk('');
  return rows.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

/** A link the file system cannot make here: another volume, a limit, a file system without links. */
function cannotLink(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  return code === 'EXDEV' || code === 'EMLINK' || code === 'EPERM' || code === 'ENOTSUP';
}

/**
 * Give `target` the tree of `source` without writing the bytes again.
 *
 * Directories are made, files are hard links and symbolic links are made anew; a file that cannot
 * be linked (the two places are on different volumes) is copied, and the result says so. The
 * target then shares each file with the source, so a writer that changes a file where it lies
 * changes both: `entryIsUnchanged` is how the owner of the source learns of it before it trusts
 * the source again.
 *
 * A file `writtenInPlace` names is copied instead, so the two places never share it: a build that
 * appends to it where it lies changes its own copy and no saved entry.
 */
export async function linkCacheTree(
  source: string,
  target: string,
  linkFile: (from: string, to: string) => Promise<void> = link,
  writtenInPlace: WrittenInPlace | null = null,
): Promise<CacheTransfer> {
  const outcome: CacheTransfer = {
    transfer: 'linked',
    files: 0,
    bytes: 0,
    ...(writtenInPlace === null ? {} : { inPlace: { files: 0, bytes: 0 } }),
  };
  const place = async (
    from: string,
    to: string,
    kind: { isSymbolicLink(): boolean },
    relative: string,
  ): Promise<void> => {
    outcome.files += 1;
    if (kind.isSymbolicLink()) {
      await symlink(await readlink(from), to);
      return;
    }
    if (outcome.inPlace !== undefined && writtenInPlace?.(relative)) {
      await copyFile(from, to);
      const { size } = await lstat(to);
      outcome.bytes += size;
      outcome.inPlace.files += 1;
      outcome.inPlace.bytes += size;
      return;
    }
    if (outcome.transfer === 'linked') {
      try {
        await linkFile(from, to);
      } catch (error) {
        if (!cannotLink(error)) throw error;
        outcome.transfer = 'copied';
      }
    }
    if (outcome.transfer === 'copied') await copyFile(from, to);
    outcome.bytes += (await lstat(to)).size;
  };
  const walk = async (relative: string): Promise<void> => {
    await mkdir(path.join(target, relative), { recursive: true });
    const entries = await readdir(path.join(source, relative), { withFileTypes: true });
    for (const entry of entries) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) await walk(child);
      else await place(path.join(source, child), path.join(target, child), entry, child);
    }
  };
  const whole = await lstat(source);
  if (whole.isDirectory()) await walk('');
  /* A cache that is one file has no path below itself: its own name is what a glob is asked. */ else
    await place(source, target, whole, path.basename(source));
  return outcome;
}

/** The JSON a text holds, or null when it holds none: a record cut short is an unreadable one. */
function parsedOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // tolerates: a record that is not JSON; null fails the schema, so no entry reads as recorded and each is copied, never linked.
    return null;
  }
}

/** What the cache root recorded about its entries; nothing when the record is absent or unreadable. */
async function recordedEntries(
  cacheRoot: string,
): Promise<Record<string, ManifestRow[]>> {
  const text = await orNullWhenAbsent(() =>
    readFile(path.join(cacheRoot, BUILD_CACHE_ENTRIES_FILE), 'utf8'),
  );
  const recorded = CacheEntriesSchema.safeParse(
    text === null ? null : parsedOrNull(text),
  );
  return recorded.success ? recorded.data.entries : {};
}

/**
 * Record what the entry `name` of the cache root holds now; returns its files and bytes. Records
 * of entries the root no longer holds are dropped in the same write.
 */
export async function recordCacheEntry(
  cacheRoot: string,
  name: string,
): Promise<{ files: number; bytes: number }> {
  const files = await describeTree(path.join(cacheRoot, name));
  const present = new Set(await readdir(cacheRoot));
  const kept = Object.entries(await recordedEntries(cacheRoot)).filter(
    ([known]) => known !== name && present.has(known),
  );
  await writeFile(
    path.join(cacheRoot, BUILD_CACHE_ENTRIES_FILE),
    JSON.stringify({
      schema: 'build-cache-entries/v1',
      entries: Object.fromEntries([...kept, [name, files]]),
    }),
  );
  return { files: files.length, bytes: files.reduce((sum, [, size]) => sum + size, 0) };
}

/**
 * Whether a saved entry is still what was saved.
 *
 * `unchanged`: every file is there with the size and modification time recorded at the save, and
 * no other; `changed` names the first difference; `unrecorded`: the root holds no record of the
 * entry, which is how an entry saved before records existed looks. Such an entry was never shared
 * with a build, so it is intact, and nothing can show a later change to it: it is copied, not
 * linked.
 */
export async function entryIsUnchanged(
  cacheRoot: string,
  name: string,
): Promise<
  { status: 'unchanged' } | { status: 'unrecorded' } | { status: 'changed'; what: string }
> {
  const expected = (await recordedEntries(cacheRoot))[name];
  if (expected === undefined) return { status: 'unrecorded' };
  const present = await describeTree(path.join(cacheRoot, name));
  for (let index = 0; index < Math.max(present.length, expected.length); index += 1) {
    const now = present[index];
    const then = expected[index];
    if (now === undefined) return { status: 'changed', what: `${then?.[0]} is gone` };
    if (then === undefined || now[0] !== then[0])
      return {
        status: 'changed',
        what:
          then === undefined || now[0] < then[0]
            ? `${now[0]} appeared`
            : `${then[0]} is gone`,
      };
    if (now[1] !== then[1] || now[2] !== then[2])
      return { status: 'changed', what: `${now[0]} was written after the save` };
  }
  return { status: 'unchanged' };
}
