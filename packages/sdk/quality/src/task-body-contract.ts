import type { JournalEntry } from './backlog-contract-journal.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import {
  type DocumentVocabulary,
  labelWithColon,
  writtenLabel,
} from './document-vocabulary.ts';
import {
  fencedOpenBoxes,
  parseTaskBody,
  sharesPlanAndAcceptance,
  type TaskBodyItem,
} from './task-body.ts';
import {
  inspectCopyPasteEvidence,
  inspectFalseCheckboxEvidence,
  owesTaskRule,
} from './task-body-evidence.ts';

function finding(
  file: string,
  item: { line: number },
  token: string,
  reason: string,
  hint: string,
): BacklogFinding {
  return { file, line: item.line, token, reason, hint, repairable: false };
}

/**
 * What to do about a box that sits in neither list.
 *
 * A heading that names both lists is a different mistake from a box under a heading
 * that names neither: the author wrote the two lists and joined them, so the repair is
 * to split the heading, not to rewrite the items as prose.
 */
function outsideTheListsHint(
  item: TaskBodyItem,
  box: string,
  vocabulary: DocumentVocabulary,
): string {
  const section = item.sectionHeading;
  if (sharesPlanAndAcceptance(section, vocabulary)) {
    return `a ${box} under «${section}»: one heading cannot hold both lists, because a tick in the plan carries \`${labelWithColon(vocabulary, 'done')}\` and a tick in the acceptance carries \`${labelWithColon(vocabulary, 'verified')}\`. Split it into \`## ${writtenLabel(vocabulary, 'plan')}\` and \`## ${writtenLabel(vocabulary, 'acceptance')}\` and put each box under its own`;
  }
  const where =
    section === ''
      ? 'before any `##` section'
      : item.heading === section
        ? `«${section}»`
        : `«${item.heading}» in «${section}»`;
  return `a ${box} under ${where}: boxes live in the plan and the acceptance only, where a tick is a promise with its evidence under it. Elsewhere it is a second list that drifts from the first — write the item as prose, or move it into the list it belongs to`;
}

/**
 * Whether a closed record says what became of its work: a ticked item in the plan or the
 * acceptance, or a line that moved or rejected it.
 *
 * Every rule that asks whether a `done/` record holds an outcome reads this one answer
 * (`done-without-closed-boxes`, and `implemented-without-work` on a closed record). Two
 * readings of the same fact disagreed once: a task taken into work, rolled back by its
 * owner and closed with every item rejected passed one rule and stayed red under the
 * other forever, in a record nobody may edit.
 */
export function closedRecordHasOutcome(items: readonly TaskBodyItem[]): boolean {
  return items.some(
    (item) =>
      item.state === 'moved' ||
      item.state === 'rejected' ||
      ((item.section === 'plan' || item.section === 'acceptance') &&
        item.state === 'done'),
  );
}

/** What a closed record without an outcome lacks: any box at all, or boxes in one of the two lists. */
function outcomelessHint(
  items: readonly TaskBodyItem[],
  vocabulary: DocumentVocabulary,
): string {
  const elsewhere = [
    ...new Set(
      items
        .filter((item) => item.section !== 'plan' && item.section !== 'acceptance')
        .map((item) => item.sectionHeading),
    ),
  ];
  if (elsewhere.length > 0)
    return `a closed record in done/ has its boxes under ${elsewhere
      .map((heading) => (heading === '' ? 'no `##` section' : `«${heading}»`))
      .join(
        ', ',
      )}, which is neither \`## ${writtenLabel(vocabulary, 'plan')}\` nor \`## ${writtenLabel(vocabulary, 'acceptance')}\`, so no list of it records an outcome. Each closed item belongs in the list whose promise it keeps`;
  return `a closed record in done/ carries no closed \`[x]\` item (nor any \`- ${labelWithColon(vocabulary, 'moved')}\` / \`- ${labelWithColon(vocabulary, 'rejected')}\` disposition). Record the closed plan/acceptance items with their evidence`;
}

/** The evidence a ticked item owes: the plan names what was made, the acceptance how it was checked. */
function missingEvidence(item: TaskBodyItem): 'done' | 'verified' | null {
  /* A label with nothing after it proves nothing, and a step's evidence proves the step. */
  const keys = new Set(
    item.fields.filter((field) => field.value !== '').map((field) => field.key),
  );
  if (item.section === 'plan' && !keys.has('done')) return 'done';
  if (item.section === 'acceptance' && !keys.has('verified')) return 'verified';
  return null;
}

/**
 * What the body of one task owes, when it owes the form at all.
 *
 * Four refusals, each a place where a tick and the truth used to part: a box
 * outside the two lists, a tick with no proof under it, a closed item over open
 * steps, and an open box in a closed record. The last is the oldest rule of the
 * archive and the one nothing enforced — a record in `done/` with an open box
 * says two opposite things about the same work.
 */
export function inspectTaskBody(
  file: string,
  text: string,
  input: {
    since: string | undefined;
    evidenceSince?: string | undefined;
    participants: readonly JournalEntry[];
    closedRecord: boolean;
    /** The words the task is written in, as its repository declares them. */
    vocabulary: DocumentVocabulary;
  },
): BacklogFinding[] {
  const { vocabulary } = input;
  const owesForm = owesTaskRule(text, input);
  const owesEvidence = owesTaskRule(text, {
    since: input.evidenceSince,
    participants: input.participants,
  });
  if (!owesForm && !owesEvidence) return [];
  const findings: BacklogFinding[] = [];
  const parsed = parseTaskBody(text, vocabulary);
  if (owesForm) {
    if (input.closedRecord) {
      for (const box of fencedOpenBoxes(text)) {
        findings.push(
          finding(
            file,
            box,
            box.text,
            'open-box-in-fence-of-closed-record',
            `a closed record quotes an open \`- [ ]\` inside a fenced block: anyone searching the archive for open boxes reads it as a criterion this work left unmet. Write the quoted list without a box marker, or outside the fence as \`- ${labelWithColon(vocabulary, 'moved')} …\` with its address`,
          ),
        );
      }
    }
    for (const item of parsed.items) {
      if (item.state === 'moved' || item.state === 'rejected') continue;
      const box = item.state === 'done' ? '[x]' : '[ ]';
      if (item.section !== 'plan' && item.section !== 'acceptance') {
        findings.push(
          finding(
            file,
            item,
            item.heading,
            'checkbox-outside-plan-and-acceptance',
            outsideTheListsHint(item, box, vocabulary),
          ),
        );
        continue;
      }
      if (input.closedRecord && item.state === 'open') {
        findings.push(
          finding(
            file,
            item,
            item.text,
            'open-box-in-closed-record',
            `a closed record with an open box says the work is finished and that it is not. Tick it with its evidence, or write it without a box as \`- ${labelWithColon(vocabulary, 'moved')} <what> → <task>.md\` or \`- ${labelWithColon(vocabulary, 'rejected')} <what> — <reason>\``,
          ),
        );
      }
      for (const step of item.steps) {
        if (step.done) continue;
        if (input.closedRecord) {
          findings.push(
            finding(
              file,
              step,
              step.text,
              'open-box-in-closed-record',
              'an open step in a closed record: the step is either done, with its item, or it is work that moved and is written as such',
            ),
          );
        }
        if (item.state === 'done') {
          findings.push(
            finding(
              file,
              step,
              step.text,
              'ticked-item-with-open-steps',
              `«${item.text}» is ticked while this step under it is not; an item is done when its steps are`,
            ),
          );
        }
      }
      if (item.state !== 'done') continue;
      const missing = missingEvidence(item);
      if (missing === null) continue;
      /* When evidence rules are active, an empty label is reported as `false-checkbox-evidence` below rather than twice. */
      if (owesEvidence && item.fields.some((entry) => entry.key === missing)) continue;
      const label = labelWithColon(vocabulary, missing);
      findings.push(
        finding(
          file,
          item,
          item.text,
          'ticked-without-evidence',
          `a tick in the ${item.section === 'plan' ? 'plan' : 'acceptance'} carries its evidence under it as \`${label}\` — ${
            missing === 'done'
              ? 'where the result is: a file, a test, a commit, a number'
              : 'how it was checked: a command, a test, a run with its count'
          }. Without it the tick is a claim nobody can verify`,
        ),
      );
    }
  }
  if (owesEvidence) {
    findings.push(
      ...inspectFalseCheckboxEvidence(file, parsed.items, {
        requireField: !owesForm,
        vocabulary,
      }),
    );
    findings.push(...inspectCopyPasteEvidence(file, parsed.items, vocabulary));
    if (input.closedRecord) {
      if (!closedRecordHasOutcome(parsed.items)) {
        findings.push(
          finding(
            file,
            { line: 1 },
            'done',
            'done-without-closed-boxes',
            outcomelessHint(parsed.items, vocabulary),
          ),
        );
      }
    }
  }
  return findings;
}
