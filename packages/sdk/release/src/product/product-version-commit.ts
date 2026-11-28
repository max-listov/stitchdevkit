import { ReleasePublicSummarySchema } from '../../../src/release-transition.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';

/** The selected trailer is provenance only; commit bodies never supply public text. */
export const PRODUCT_VERSION_SOURCE_TRAILER = 'DevKit-Release-Source';
export const PRODUCT_VERSION_COMMIT_FORMAT = `%H%n%s%n%(trailers:key=${PRODUCT_VERSION_SOURCE_TRAILER},valueonly)`;

/** Historical naming subjects carry no public account of work. */
export function isProductVersionSubject(subject: string): boolean {
  return /^chore\(release\): version \S+ \S+$/.test(subject);
}

/**
 * The first item of a version's notes as one line, without its closing full stop: the notes start
 * with what matters most, which a fix of a refused gate committed last does not.
 */
export function leadingNotesItem(notes: string): string | null {
  const lines = notes.split('\n');
  const start = lines.findIndex((line) => /^[-*] \S/.test(line));
  if (start === -1) return null;
  const parts = [lines[start]?.slice(2).trim() ?? ''];
  for (const line of lines.slice(start + 1)) {
    if (!/^\s+\S/.test(line)) break;
    parts.push(line.trim());
  }
  return parts.join(' ').replace(/\.$/, '') || null;
}

/**
 * The version commit's message. Its subject is the public account of the work: the leading item of
 * the notes it fixes to the version, else the source commit's own subject, each only when it is
 * one valid public line; a source that is itself a version commit, or no valid line, names the
 * version instead. The trailer says which source commit the account belongs to.
 */
export function productVersionCommitMessage(input: {
  head: string;
  subject: string;
  notesSubject: string | null;
  provenance: string;
  unitId: string;
  version: string;
}): string {
  const publicLine = (text: string | null): text is string =>
    text !== null &&
    !isProductVersionSubject(text) &&
    ReleasePublicSummarySchema.safeParse({
      status: 'available',
      text,
      source: { kind: 'commit-subject', sha: input.head },
    }).success;
  const work =
    input.provenance === ''
      ? [input.notesSubject, input.subject].find(publicLine)
      : undefined;
  return `${work ?? `chore(release): version ${input.unitId} ${input.version}`}\n\n${PRODUCT_VERSION_SOURCE_TRAILER}: ${work ? GitShaSchema.parse(input.head) : 'none'}`;
}
