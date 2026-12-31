import path from 'node:path';
import { gitQuery } from './git-query.ts';
import { decodeNullSeparated } from './repository-text.ts';
import { inSkippedDirectory } from './source-folders.ts';

const GIT_LIST_MAX_BYTES = 32 * 1024 * 1024;

/**
 * The files Git lists, tracked or not ignored, without dependencies and build output: sorted paths
 * from the root. A tree without Git has none to list.
 */
export async function listRepositoryFiles(root: string): Promise<string[]> {
  const listed = await gitQuery(
    root,
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    GIT_LIST_MAX_BYTES,
  );
  if (listed === null) return [];
  return [...new Set(decodeNullSeparated(listed))]
    .filter((file) => !inSkippedDirectory(file))
    .sort();
}

/** The folders of installed packages and of Git itself: no walk enters them, whatever lists them. */
const NEVER_ENTERED: ReadonlySet<string> = new Set(['.git', 'node_modules']);

/**
 * Whether a walk of the disk passes a folder over. `names` are what output is usually called; a folder
 * of such a name that holds files of the repository is source, and only Git can say so.
 */
export async function passedOverFolders(
  root: string,
  names: ReadonlySet<string>,
): Promise<(folder: string) => boolean> {
  const listed = await gitQuery(
    root,
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    GIT_LIST_MAX_BYTES,
  );
  const sources = new Set<string>();
  for (const file of listed === null ? [] : decodeNullSeparated(listed)) {
    const segments = file.split('/').slice(0, -1);
    segments.forEach((segment, index) => {
      if (names.has(segment))
        sources.add(path.resolve(root, ...segments.slice(0, index + 1)));
    });
  }
  return (folder) => {
    const name = path.basename(folder);
    if (NEVER_ENTERED.has(name)) return true;
    return names.has(name) && !sources.has(path.resolve(folder));
  };
}
