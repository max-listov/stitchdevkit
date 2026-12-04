import type { RepositoryPolicy } from './repository-content-contract.ts';

export type ClientSourceNameFindingKind =
  | 'repository-key'
  | 'repo-path'
  | 'document-name';

export interface ClientSourceNameHit {
  file: string;
  line: number;
  kind: ClientSourceNameFindingKind;
  match: string;
}

export interface PrivateNameReferenceSet {
  privateKeys: readonly string[];
  repoName: string;
  topLevelEntries: readonly string[];
  datedDocuments: readonly string[];
}

/**
 * The repository keys a public or client file must not name: this repository's own key when it is
 * private, and every paired repository declared private (`policy: own-private`, or a
 * `private-workspace` relation, which is private by definition).
 */
export function privateRepositoryKeys(settings: {
  participantPolicy?: RepositoryPolicy;
  repositoryKey?: string;
  pairedRepos?: readonly {
    repositoryId: string;
    policy?: RepositoryPolicy;
    relation?: string;
  }[];
}): string[] {
  const keys = new Set<string>();
  if (
    settings.participantPolicy === 'own-private' &&
    settings.repositoryKey !== undefined
  ) {
    keys.add(settings.repositoryKey);
  }
  for (const paired of settings.pairedRepos ?? []) {
    if (paired.policy === 'own-private' || paired.relation === 'private-workspace') {
      keys.add(paired.repositoryId);
    }
  }
  return [...keys];
}

const URL_AUTHORITY_PREFIX = /(?:^|[^A-Za-z0-9+.-])(?:https?|ssh|git):\/\/[^/\s]+\/$/iu;
const TRAILING_WORD_CHAR = /[A-Za-z0-9_-]/;

/**
 * Whether a line names a repository key (`owner/repo`) as a whole key, not as the prefix of a
 * longer one. Allows `'/'` immediately before `key` only when preceded by a forge URL
 * scheme+authority prefix (`https://host/`, `http://host/`, `ssh://user@host/`, `git://host/`).
 */
export function mentionsKey(line: string, key: string): boolean {
  if (key.length === 0) return false;
  for (let at = line.indexOf(key); at !== -1; at = line.indexOf(key, at + 1)) {
    const before = line[at - 1] ?? '';
    const after = line[at + key.length] ?? '';
    const beforeOk =
      before === '/'
        ? URL_AUTHORITY_PREFIX.test(line.slice(0, at))
        : !/[A-Za-z0-9._/-]/.test(before);
    if (beforeOk && !TRAILING_WORD_CHAR.test(after)) return true;
  }
  return false;
}

const SYSTEM_SERVICE_PREFIX =
  /(?:^|[^A-Za-z0-9._/-])\/(?:srv|var|opt|etc|usr|run|tmp)\/$/;
export const DATED_MARKDOWN_NAME = /^\d{4}-\d{2}-\d{2}-[A-Za-z0-9._-]+\.md$/;
const DATED_DOCUMENT_TOKEN = /\d{4}-\d{2}-\d{2}-[A-Za-z0-9._-]+\.md/g;
const BOUNDARY_WORD_CHAR = /[A-Za-z0-9._-]/;

/**
 * Linear-time scan of one client text file against private repository keys, `<repoName>/<topLevel>`
 * repository paths, and dated private document names (`YYYY-MM-DD-*.md`).
 *
 * System directory paths such as `/srv/<repoName>` or `/srv/<repoName>/data` are explicitly excluded
 * so server deployment directories sharing a repository slug never trigger false positives.
 */
export function findPrivateNameHitsInText(
  file: string,
  text: string,
  names: PrivateNameReferenceSet,
): ClientSourceNameHit[] {
  const hits: ClientSourceNameHit[] = [];
  const topLevelSet = new Set(names.topLevelEntries);
  const datedDocSet = new Set(names.datedDocuments);
  const repoPrefix = names.repoName.length > 0 ? `${names.repoName}/` : '';
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const lineNumber = index + 1;
    const seen = new Set<string>();
    const record = (kind: ClientSourceNameFindingKind, match: string) => {
      const dedupeKey = `${kind}\0${match}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      hits.push({ file, line: lineNumber, kind, match });
    };

    for (const key of names.privateKeys) {
      if (mentionsKey(line, key)) {
        record('repository-key', key);
      }
    }

    if (repoPrefix.length > 0 && topLevelSet.size > 0) {
      for (
        let at = line.indexOf(repoPrefix);
        at !== -1;
        at = line.indexOf(repoPrefix, at + 1)
      ) {
        const before = line[at - 1] ?? '';
        if (BOUNDARY_WORD_CHAR.test(before)) continue;
        const prefixSlice = line.slice(0, at);
        if (SYSTEM_SERVICE_PREFIX.test(prefixSlice)) continue;
        const afterStart = at + repoPrefix.length;
        let afterEnd = afterStart;
        while (afterEnd < line.length) {
          const ch = line[afterEnd] ?? '';
          if (!BOUNDARY_WORD_CHAR.test(ch)) break;
          afterEnd += 1;
        }
        if (afterEnd === afterStart) continue;
        const segment = line.slice(afterStart, afterEnd);
        let matchedSegment: string | null = null;
        if (topLevelSet.has(segment)) {
          matchedSegment = segment;
        } else if (
          segment.endsWith('.') &&
          (line[afterEnd] ?? '') !== '/' &&
          !TRAILING_WORD_CHAR.test(line[afterEnd] ?? '')
        ) {
          const trimmed = segment.replace(/\.+$/u, '');
          if (trimmed.length > 0 && topLevelSet.has(trimmed)) {
            matchedSegment = trimmed;
          }
        }
        if (matchedSegment === null) continue;
        record('repo-path', `${names.repoName}/${matchedSegment}`);
      }
    }

    if (datedDocSet.size > 0) {
      DATED_DOCUMENT_TOKEN.lastIndex = 0;
      for (const matched of line.matchAll(DATED_DOCUMENT_TOKEN)) {
        const token = matched[0] ?? '';
        const at = matched.index ?? 0;
        if (!datedDocSet.has(token)) continue;
        const before = line[at - 1] ?? '';
        let afterIndex = at + token.length;
        while (line[afterIndex] === '.') afterIndex += 1;
        const after = line[afterIndex] ?? '';
        if (BOUNDARY_WORD_CHAR.test(before) || TRAILING_WORD_CHAR.test(after)) continue;
        record('document-name', token);
      }
    }
  }

  return hits;
}
