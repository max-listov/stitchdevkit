import path from 'node:path';
import { frontmatterHeader } from '../../src/frontmatter.ts';
import { backlogFileLocation } from './backlog-file-location.ts';
import { markdownDirectory, markdownTree } from './backlog-files.ts';
import { BACKLOG_STAGES, type BacklogStage } from './backlog-reference.ts';
import { DATE, isDocumentTime, stampInstant } from './document-time.ts';

/**
 * Reading the corpus, and reading one document's facts out of it.
 *
 * Everything here answers a question about what is written — which task files
 * exist and in which stages, what a document's frontmatter is, what one field
 * says, whether one timestamp precedes another. None of it judges anything, and
 * that is the seam: the lanes that judge all read through these, so a change to
 * how a document is read reaches every rule at once instead of one of them.
 */

export const FENCE = /^---[ \t\r]*$/;

/** Archive placement is declared by the backlog roots; lifecycle validity is checked separately. */
export function isArchivedBacklogFile(
  file: string,
  backlogRoots: readonly string[],
): boolean {
  return backlogRoots.some(
    (backlogRoot) => path.dirname(file) === path.join(backlogRoot, 'done'),
  );
}

/** Every task file name in the backlog, with the stages it was found in. */
export async function readTasks(
  root: string,
  backlogRoots: readonly string[],
): Promise<Map<string, BacklogStage[]>> {
  const tasks = new Map<string, BacklogStage[]>();
  for (const backlogRoot of backlogRoots) {
    for (const stage of BACKLOG_STAGES) {
      const directory = path.join(root, backlogRoot, stage);
      const entries = await markdownDirectory(directory);
      if (!entries) continue;
      for (const absolute of entries.files) {
        const name = path.basename(absolute);
        if (
          backlogFileLocation(path.join(backlogRoot, stage, name), backlogRoots).kind !==
          'task'
        )
          continue;
        tasks.set(name, [...(tasks.get(name) ?? []), stage]);
      }
    }
  }
  return tasks;
}

/**
 * Every document name this scan can see, which is the denominator a reference
 * is missing against.
 *
 * `related` was resolved against the backlog alone, so a research document
 * pointing at another research document — a link the canon offers no other
 * field for — was reported as naming a task that does not exist. Both halves
 * of that sentence were wrong: the file was there, in a root this scan reads,
 * and it was never a task. A gate reporting the limits of the set it happened
 * to search, as a defect in the document, is the same shape as a filter that
 * silently narrows its own area.
 *
 * Read as a pre-pass because the walk resolves references while it goes, so
 * the last document is not known when the first reference is judged.
 */
export async function readDocumentNames(
  root: string,
  scanRoots: readonly string[],
): Promise<Set<string>> {
  const names = new Set<string>();
  for (const scanRoot of scanRoots) {
    for (const absolute of (await markdownTree(path.join(root, scanRoot))).files) {
      names.add(path.basename(absolute));
    }
  }
  return names;
}

export function frontmatterOf(text: string): string {
  return frontmatterHeader(text) ?? '';
}

export function statusOf(text: string): string | null {
  return /^status:[ \t]*(\S+)/m.exec(frontmatterOf(text))?.[1] ?? null;
}

/** A scalar frontmatter field, read as written. */
/**
 * A frontmatter value, as YAML means it rather than as the line spells it.
 *
 * Quoting a scalar is how YAML is written, not what it says: `updated: "…"` and
 * `updated: …` are the same string. Reading the quotes as part of the value made
 * the shape check refuse a correct document — a timestamp carrying its day, hour
 * and zone was reported as not carrying them, and the only ways out were to
 * unquote a value to satisfy a parser or to stop believing the gate. Both are
 * worse than the defect. Quotes are stripped only as a matched pair, so a value
 * that merely contains one is untouched.
 */
export function fieldOf(text: string, field: string): string | null {
  const match = new RegExp(`^${field}:[ \\t]*(.*?)[ \\t\\r]*$`, 'm').exec(
    frontmatterOf(text),
  );
  const raw = match?.[1] ?? null;
  if (raw === null || raw === '') return null;
  const unquoted =
    raw.length > 1 &&
    (raw.startsWith('"') || raw.startsWith("'")) &&
    raw.endsWith(raw[0] ?? '')
      ? raw.slice(1, -1)
      : raw;
  return unquoted === '' ? null : unquoted;
}

/**
 * The instant a stamp names, in milliseconds, or NaN when it names none.
 *
 * `Date.parse` refuses a space before the offset, and returns NaN rather than saying so —
 * a comparison against NaN is false, which reads as "not earlier" and quietly demands the
 * field from work that predates the rule. The offset may be `+07:00` or `+0700`, so two
 * stamps are compared as instants and never as strings.
 */
export function instantOf(value: string): number {
  if (!isDocumentTime(value)) return Number.NaN;
  return DATE.test(value) ? Date.parse(value) : (stampInstant(value) ?? Number.NaN);
}

/**
 * What a task states about who is answerable, checked where it can disagree.
 *
 * There is no single line naming the current worker, and the check that
 * compared one against the log is gone with it: being single, such a line was
 * overwritten on every handover, so the author disappeared the moment an
 * implementer arrived and two different facts fought over one string. The
 * append-only log answers both, and whoever leads now is its newest entry — a
 * derived value with nowhere to drift from.
 *
 * `requested-by` is optional on purpose: a task a project raised for itself
 * would have to name its own key in every file forever, and a field that
 * demands noise stays unfilled. Two rules cost nothing — when it is there, the
 * registry issued it, and it is not the repository the task lives in.
 */
/**
 * Whether a task was written before a requirement began.
 *
 * Both sides may carry an hour or only a date. With an hour on both, the
 * instants are compared and the cut is exact to the minute. Otherwise the day
 * decides, and the day a requirement begins is inside it: a task that states
 * only its day cannot be placed against a mid-day rule, and it falls under it
 * — the same answer an undated task gets, and the only one that keeps the
 * threshold monotone. Sharpening `since` from a date to the hour it truly
 * began must never widen the set it excuses, and it used to: the mercy that
 * once lived here exempted every date-only task of exactly the day the hour
 * was added for.
 *
 * This paragraph is the third of its kind to be corrected in a day. It
 * survived the behaviour it described and answered confidently backwards,
 * which is the same defect as a refusal that drops what it knew and a count
 * that reads as the whole answer: a plausible reply where "I do not know"
 * was the truth.
 */
export function precedes(created: string, since: string): boolean {
  if (!isDocumentTime(created) || !isDocumentTime(since)) return false;
  const timed = (value: string) => /\d{2}:\d{2}/.test(value);
  const day = (value: string) => value.slice(0, 10);
  if (timed(created) && timed(since)) {
    const left = instantOf(created);
    const right = instantOf(since);
    return left < right;
  }
  if (day(created) !== day(since)) return day(created) < day(since);
  /*
   * Same day, and only one side carries an hour, so the task cannot be placed
   * against the rule. It is treated as falling under it, which is the same
   * answer an undated task already gets and the only one that keeps the
   * threshold monotone.
   *
   * The mercy that used to live here — an unplaceable task precedes the rule —
   * looked kinder and behaved perversely. A repository refining `since` from a
   * date to the hour it actually began exempted every date-only task written
   * that day, so sharpening the threshold LOOSENED it over exactly the day it
   * was sharpened for, and it read as the opposite. One repository measured
   * that with two probe tasks: a task dated the same day was refused under
   * `since: 2026-09-01` and accepted under `since: 2026-09-01 23:02 +00:00`.
   *
   * Nothing is invented by refusing the mercy. A date-only task states the day
   * and no more; the day is the day the rule began, and "from this date"
   * plainly includes it — which is already what both sides at date precision
   * mean.
   */
  return false;
}
