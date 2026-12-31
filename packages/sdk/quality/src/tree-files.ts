import { type BigIntStats, lstatSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../../src/canonical-json.ts';
import { isMissing } from '../../src/fs-presence.ts';
import { gitQuery } from './git-query.ts';
import { decodeNullSeparated } from './repository-text.ts';

/*
 * The files of a tree by what they hold, for the checks that remember what they found.
 */

const LISTING_MAX_BYTES = 64 * 1024 * 1024;

interface TreeFile {
  /** The first half of the sha256 of the bytes, or where a link leads. */
  readonly content: string;
  /** What the disk says of the file: another one means it was written since. */
  readonly stamp: string;
  /** What its `biome-ignore` comments name, as written before the colon. */
  readonly suppressions: readonly string[];
}

export interface TreeFiles {
  /** By path from the root, sorted. */
  readonly files: ReadonlyMap<string, TreeFile>;
  /** The paths and what they hold, in one word. */
  readonly digest: string;
}

export const digestOf = (...parts: readonly string[]): string =>
  sha256Hex(parts.join('\0')).slice(0, 32);

const stampOf = (stats: BigIntStats): string =>
  [stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs, stats.mode].join('.');

const statsOf = (file: string): BigIntStats | null => {
  try {
    return lstatSync(file, { bigint: true });
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
};

/** What Git calls a file of the tree, or one it ignores. The excludes of the person are no rule of the repository. */
const LISTED = {
  tree: ['--cached', '--others', '--exclude-standard'],
  ignored: ['--others', '--ignored', '--exclude-standard'],
  /** What was generated or built: an import may lead there, and a configuration may extend it. */
  generated: ['--others', '--ignored', '--exclude-standard'],
} as const;
const GENERATED = /\.(?:[cm]?[jt]sx?|json)$/;
export type TreePart = keyof typeof LISTED;

/** The files of a part. Installed packages are in none. */
async function listFiles(root: string, part: TreePart): Promise<string[] | null> {
  const list = await gitQuery(
    root,
    [
      ...['-c', 'core.excludesFile=', 'ls-files', ...LISTED[part], '-z'],
      ...['--', ':(exclude,glob)**/node_modules/**'],
    ],
    LISTING_MAX_BYTES,
  );
  if (list === null) return null;
  const names = [...new Set(decodeNullSeparated(list))].sort();
  return part === 'generated' ? names.filter((name) => GENERATED.test(name)) : names;
}

const SUPPRESSION = /biome-ignore(?:-all|-start|-end)?\s+([^\s:]+)/g;

function readFile(absolute: string, stats: BigIntStats): TreeFile {
  const stamp = stampOf(stats);
  if (stats.isSymbolicLink())
    return { content: `link ${readlinkSync(absolute)}`, stamp, suppressions: [] };
  const bytes = readFileSync(absolute);
  return {
    content: sha256Hex(bytes).slice(0, 32),
    stamp,
    suppressions: bytes.includes('biome-ignore')
      ? [
          ...new Set(
            [...bytes.toString().matchAll(SUPPRESSION)].map((hit) => hit[1] ?? ''),
          ),
        ]
      : [],
  };
}

/** Every file of a part as it lies there, or `null` where Git cannot list it or a file is another repository. */
export async function readTreeFiles(
  root: string,
  part: TreePart,
): Promise<TreeFiles | null> {
  const names = await listFiles(root, part);
  if (names === null) return null;
  const files = new Map<string, TreeFile>();
  for (const name of names) {
    const absolute = path.join(root, name);
    const stats = statsOf(absolute);
    if (stats === null) continue;
    if (!stats.isFile() && !stats.isSymbolicLink()) return null;
    files.set(name, readFile(absolute, stats));
  }
  return {
    files,
    digest: digestOf(...[...files].map(([name, { content }]) => `${name}\0${content}`)),
  };
}

/** Whether the tree is still the one that was read: no file came, went or was written. */
export async function isSameTree(
  root: string,
  part: TreePart,
  { files }: TreeFiles,
): Promise<boolean> {
  const names = await listFiles(root, part);
  if (names === null) return false;
  let present = 0;
  for (const name of names) {
    const stats = statsOf(path.join(root, name));
    if (stats === null) continue;
    present += 1;
    if (files.get(name)?.stamp !== stampOf(stats)) return false;
  }
  return present === files.size;
}
