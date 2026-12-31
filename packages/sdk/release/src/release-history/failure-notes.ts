import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { CodedError } from '../../../src/coded-error.ts';
import {
  type ReleaseFailureNote,
  ReleaseFailureNoteSchema,
} from './failure-note-contract.ts';
import { isFailedRelease } from './fold.ts';
import { releaseHistoryRoot } from './read.ts';
import {
  changeReleaseHistory,
  keepsFailureNotes,
  parseStoredNote,
  readReleaseHistory,
} from './store.ts';

/** Written after a change of the notes: the journals do not tell of one, and the signal of a node waits on files. */
export const FAILURE_NOTES_CHANGED_FILE = 'failure-notes-changed';

async function tellChange(root: string, at: string): Promise<void> {
  await writeFileAtomic(path.join(root, FAILURE_NOTES_CHANGED_FILE), `${at}\n`, {
    mode: 0o640,
  });
}

/** Say why a release failed. The same words of the same author said again are the note that is there. */
export async function writeReleaseFailureNote(
  said: Pick<ReleaseFailureNote, 'action' | 'cause' | 'release' | 'tasks' | 'who'>,
  options: { root?: string; now?: Date } = {},
): Promise<ReleaseFailureNote> {
  const root = options.root ?? releaseHistoryRoot();
  const at = (options.now ?? new Date()).toISOString();
  const note = ReleaseFailureNoteSchema.parse({
    ...said,
    id: randomUUID(),
    at,
    withdrawn: null,
  });
  const kept = await changeReleaseHistory(root, (history) => {
    const releases = history.releasesOf(note.release);
    if (releases.length === 0)
      throw new CodedError(
        'release-not-in-history',
        `release-not-in-history: ${note.release}: this machine knows no such release; \`devkit release-history take\` reads the ones of other machines`,
      );
    if (!releases.some(({ outcome }) => isFailedRelease(outcome)))
      throw new CodedError(
        'release-not-failed',
        `release-not-failed: ${note.release} is ${releases.map(({ outcome }) => outcome).join(', ')}`,
      );
    const same = history
      .notesOf(note.release)
      .find(
        (one) =>
          one.withdrawn === null &&
          one.cause === note.cause &&
          one.action === note.action &&
          one.who === note.who &&
          one.tasks.join('\n') === note.tasks.join('\n'),
      );
    if (same !== undefined) return same;
    history.keepNote(note);
    return note;
  });
  if (kept === note) await tellChange(root, at);
  return kept;
}

/** Take a note back. It stays in the history with who took it back and why, and readers are told to drop it. */
export async function withdrawReleaseFailureNote(
  input: { id: string; why: string; who: string | null },
  options: { root?: string; now?: Date } = {},
): Promise<ReleaseFailureNote> {
  const root = options.root ?? releaseHistoryRoot();
  const at = (options.now ?? new Date()).toISOString();
  const note = await changeReleaseHistory(root, (history) => {
    const known = history.findNote(input.id);
    if (known === null)
      throw new CodedError(
        'release-failure-note-unknown',
        `release-failure-note-unknown: ${input.id}`,
      );
    if (known.withdrawn !== null)
      throw new CodedError(
        'release-failure-note-withdrawn',
        `release-failure-note-withdrawn: ${input.id} was taken back at ${known.withdrawn.at}`,
      );
    const after = ReleaseFailureNoteSchema.parse({
      ...known,
      withdrawn: { why: input.why, who: input.who, at },
    });
    history.keepNote(after);
    return after;
  });
  await tellChange(root, at);
  return note;
}

/**
 * Take in notes another keeper has: one that is known and says the same is passed over. They are kept also when
 * the release itself is not here.
 */
export async function acceptReleaseFailureNotes(
  notes: readonly ReleaseFailureNote[],
  options: { root?: string; now?: Date; dryRun?: boolean } = {},
): Promise<{ added: number; updated: number; known: number; dryRun: boolean }> {
  const root = options.root ?? releaseHistoryRoot();
  const read = notes.map((note) => ReleaseFailureNoteSchema.parse(note));
  const dryRun = options.dryRun ?? false;
  const result = await changeReleaseHistory(
    root,
    (history) => {
      const count = { added: 0, updated: 0, known: 0 };
      for (const note of read) {
        const known = history.findNote(note.id);
        /* Nothing brings back a note that was withdrawn here. */
        if (known !== null && (known.withdrawn !== null || note.withdrawn === null)) {
          count.known += 1;
          continue;
        }
        history.keepNote(note);
        count[known === null ? 'added' : 'updated'] += 1;
      }
      return count;
    },
    { dryRun },
  );
  if (!dryRun && result.added + result.updated > 0)
    await tellChange(root, (options.now ?? new Date()).toISOString());
  return { ...result, dryRun };
}

/** The notes on one release, the withdrawn ones too, the first one said first. */
export async function readReleaseFailureNotes(
  release: string,
  root = releaseHistoryRoot(),
): Promise<ReleaseFailureNote[]> {
  const rows = await readReleaseHistory(root, (database) =>
    keepsFailureNotes(database)
      ? database
          .query('SELECT note FROM failure_notes WHERE release = ? ORDER BY changed')
          .all(release)
          .map(parseStoredNote)
      : [],
  );
  return rows ?? [];
}
