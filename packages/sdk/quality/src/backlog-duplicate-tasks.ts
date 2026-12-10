import { fieldOf } from './backlog-contract-corpus.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import { backlogFileLocation } from './backlog-file-location.ts';

/**
 * Two open tasks that name one defect: a warning, never a refusal, because whether two titles are
 * one piece of work is a judgement the backlog's owner makes, and a red the owner cannot clear by
 * deciding would teach ignoring the check.
 *
 * Two requesters handing over the same failure write it in their own words, so the titles share
 * little prose; what they share is its distinctive terms — the package, the size, the error. A
 * term is distinctive when few titles of the backlog carry it (`DISTINCTIVE_SHARE`, at least
 * `DISTINCTIVE_FLOOR` titles), and two open tasks sharing `SHARED_TERMS` of them are named
 * together. Closed tasks are not paired: a new task repeating a closed one is a regression or a
 * follow-up as often as a duplicate, and a closed record is not rewritten either way.
 */

const OPEN_STAGES = new Set(['inbox', 'planned', 'in-progress']);
const SHARED_TERMS = 3;
const DISTINCTIVE_SHARE = 0.01;
const DISTINCTIVE_FLOOR = 3;
const MIN_TERM_LENGTH = 2;

/**
 * The terms of a title: words with their `@`, `/`, `.` and `-` kept, lower-cased. No list of common
 * words is kept, in any language: a word most titles carry is not distinctive by the share above,
 * whatever language the backlog is written in.
 */
function termsOf(title: string): Set<string> {
  const terms = new Set<string>();
  for (const raw of title.toLowerCase().split(/[\s,;:!?()[\]{}"'«»`]+/u)) {
    const term = raw.replace(/^[.\-/]+|[.\-/]+$/gu, '');
    if (term.length >= MIN_TERM_LENGTH) terms.add(term);
  }
  return terms;
}

export function inspectDuplicateTasks(input: {
  readonly taskTexts: ReadonlyMap<string, string>;
  readonly backlogRoots: readonly string[];
}): BacklogFinding[] {
  const titled: { file: string; open: boolean; terms: Set<string> }[] = [];
  const titlesWith = new Map<string, number>();
  for (const [file, text] of input.taskTexts) {
    const location = backlogFileLocation(file, input.backlogRoots);
    const title = fieldOf(text, 'title');
    if (location.kind !== 'task' || title === null) continue;
    const terms = termsOf(title);
    titled.push({ file, open: OPEN_STAGES.has(location.stage), terms });
    for (const term of terms) titlesWith.set(term, (titlesWith.get(term) ?? 0) + 1);
  }
  const distinctive = Math.max(DISTINCTIVE_FLOOR, titled.length * DISTINCTIVE_SHARE);
  const open = titled
    .filter((task) => task.open)
    .sort((left, right) => left.file.localeCompare(right.file));
  const findings: BacklogFinding[] = [];
  for (const [index, task] of open.entries()) {
    for (const other of open.slice(index + 1)) {
      const shared = [...task.terms]
        .filter(
          (term) => other.terms.has(term) && (titlesWith.get(term) ?? 0) <= distinctive,
        )
        .sort();
      if (shared.length < SHARED_TERMS) continue;
      findings.push({
        file: task.file,
        line: 1,
        token: other.file.split('/').at(-1) ?? other.file,
        reason: 'possible-duplicate-task',
        hint: `Its title shares ${shared.join(', ')} with ${other.file}, terms few other titles carry: if both name one defect, keep one task, record the other requester in it, and close the other as its duplicate`,
        repairable: false,
      });
    }
  }
  return findings;
}
