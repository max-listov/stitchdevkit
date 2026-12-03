import { matchesReleasePath } from '../plan/release-path-pattern.ts';

/** One entry of `git status --porcelain=v1 -z`: its two status letters and the path it names. */
export interface ReleaseTreeEntry {
  code: string;
  path: string;
}

/**
 * The entries of `git status --porcelain=v1 -z`. A rename or a copy carries its original path
 * as the next field; it is read and dropped, because the entry is the path the tree holds now.
 */
export function releaseTreeEntries(stdout: string): ReleaseTreeEntry[] {
  const fields = stdout.split('\0');
  const entries: ReleaseTreeEntry[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] ?? '';
    if (field === '') continue;
    const code = field.slice(0, 2);
    entries.push({ code, path: field.slice(3) });
    if (code.startsWith('R') || code.startsWith('C')) index += 1;
  }
  return entries;
}

/**
 * What makes the release tree unclean: every entry but an untracked file in a path the project
 * declared outside every shipped byte (`componentGraph.ignoredPaths`, `impact.ignoredPaths`).
 *
 * A release builds the commit, never the working tree, so an untracked file there is not part of
 * what ships; a task a delivery service dropped into `docs/` while the release ran used to refuse
 * it and cost a new attestation. A changed tracked file is still a change, in any path: the
 * commit and the tree no longer agree, and saying so stays the operator's job.
 */
export function uncleanReleaseEntries(
  entries: readonly ReleaseTreeEntry[],
  ignoredPaths: readonly string[],
): ReleaseTreeEntry[] {
  return entries.filter(
    (entry) => !(entry.code === '??' && matchesReleasePath(entry.path, ignoredPaths)),
  );
}

/** The entries as `git status --porcelain` prints them, one per line. */
export function describeReleaseTreeEntries(entries: readonly ReleaseTreeEntry[]): string {
  return entries.map((entry) => `${entry.code} ${entry.path}`).join('\n');
}
