import path from 'node:path';
import { readDirentsOrEmpty } from '../../src/fs-presence.ts';
import { BACKLOG_STAGES } from './backlog-reference.ts';

function isPattern(value: string): boolean {
  return value.split('/').includes('*');
}

type DirectoryNames = (relative: string) => Promise<string[]>;

/** A prospective file contributes its parent directories to the normal layout walk. */
function directoryNames(root: string, prospectiveFile?: string): DirectoryNames {
  const prospective = new Map<string, string>();
  if (prospectiveFile !== undefined) {
    const parent = path.dirname(prospectiveFile);
    let relative = '';
    for (const part of parent === '.' ? [] : parent.split(path.sep)) {
      prospective.set(relative, part);
      relative = path.join(relative, part);
    }
  }
  return async (relative) => {
    const names = (await readDirentsOrEmpty(path.join(root, relative)))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    const next = prospective.get(relative);
    if (next !== undefined && !names.includes(next)) names.push(next);
    return names;
  };
}

async function matchingDirectories(
  namesIn: DirectoryNames,
  segments: readonly string[],
  relative = '',
): Promise<string[]> {
  const [segment, ...rest] = segments;
  if (segment === undefined) return [relative];
  const names = await namesIn(relative);
  if (segment !== '*') {
    if (!names.includes(segment)) return [];
    return matchingDirectories(namesIn, rest, path.join(relative, segment));
  }
  const matches = await Promise.all(
    names.map((name) => matchingDirectories(namesIn, rest, path.join(relative, name))),
  );
  return matches.flat();
}

export type BacklogRootExpansion = {
  pattern: string;
  roots: string[];
};

/**
 * A declared documentation root, expanded the way a backlog root already is.
 *
 * The two halves of one layout could not be written the same way: a repository
 * keeping one documentation directory per project could name its backlogs by
 * shape and had to name its documentation by hand. Seventeen literal roots, and
 * the list stops being true the day somebody adds the eighteenth project —
 * memory where the declaration exists to put a mechanism. Each half was
 * reasonable on its own, which is why the asymmetry survived being read.
 *
 * A matched directory qualifies by existing. That is the whole difference from
 * the backlog side, where a directory also has to carry a stage before it
 * counts as a backlog: documentation has no such mark, and inventing one would
 * refuse a repository for how it fills its own folders.
 */
export async function resolveDocumentationRoots(
  root: string,
  declared: readonly string[],
): Promise<{ roots: string[]; expansions: BacklogRootExpansion[] }> {
  const roots: string[] = [];
  const expansions: BacklogRootExpansion[] = [];
  const namesIn = directoryNames(root);
  for (const entry of declared) {
    if (!isPattern(entry)) {
      roots.push(entry);
      continue;
    }
    const matched = await matchingDirectories(namesIn, entry.split('/'));
    const unique = [...new Set(matched)].sort();
    if (unique.length === 0) {
      throw new Error(
        `layout.documentationRoots pattern ${entry} resolves to no directory; a shape that matches nothing names nothing`,
      );
    }
    expansions.push({ pattern: entry, roots: unique });
    roots.push(...unique);
  }
  return { roots: [...new Set(roots)], expansions };
}

export async function resolveBacklogRoots(
  root: string,
  declared: readonly string[],
  options: { prospectiveFile?: string } = {},
): Promise<{ roots: string[]; expansions: BacklogRootExpansion[] }> {
  const roots: string[] = [];
  const expansions: BacklogRootExpansion[] = [];
  const namesIn = directoryNames(root, options.prospectiveFile);
  for (const entry of declared) {
    if (!isPattern(entry)) {
      roots.push(entry);
      continue;
    }
    const matched = await matchingDirectories(namesIn, entry.split('/'));
    const qualified: string[] = [];
    for (const candidate of matched) {
      const names = await namesIn(candidate);
      if (BACKLOG_STAGES.some((stage) => names.includes(stage)))
        qualified.push(candidate);
    }
    const unique = [...new Set(qualified)].sort();
    if (unique.length === 0) {
      throw new Error(
        `layout.backlogRoots pattern ${entry} resolves to no backlog root; a matched directory counts only when it contains a backlog stage`,
      );
    }
    expansions.push({ pattern: entry, roots: unique });
    roots.push(...unique);
  }
  return { roots: [...new Set(roots)], expansions };
}
