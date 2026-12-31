import type { BacklogFinding } from './backlog-contract-schema.ts';
import type { BacklogStage } from './backlog-reference.ts';
import { owes } from './backlog-task-requirement.ts';
import {
  type DocumentVocabulary,
  sectionKeyOf,
  TASK_SECTION_KEYS,
  type TaskSectionKey,
  writtenLabel,
} from './document-vocabulary.ts';
import type { RequiredSection } from './passport-rules-schema.ts';
import { sectionHeadings } from './task-body.ts';
import { STATED_STAGES } from './task-header-fields.ts';

/** What `devkit task new` writes when it gets no text, beside what the repository requires. */
const NEW_TASK_SECTIONS: readonly TaskSectionKey[] = ['origin', 'plan', 'acceptance'];

/** The sections of a new task without a text, in the order of a task. */
export function newTaskSections(
  required: readonly RequiredSection[] | undefined,
): readonly TaskSectionKey[] {
  return TASK_SECTION_KEYS.filter(
    (key) =>
      NEW_TASK_SECTIONS.includes(key) ||
      required?.some(
        ({ section, stages }) => section === key && (stages?.includes('inbox') ?? true),
      ),
  );
}

/** A heading that starts with the name of the section and goes on: the readers know the bare name only. */
function goesOnFrom(heading: string, labels: readonly string[]): boolean {
  const folded = heading.normalize('NFC').toLowerCase();
  return labels.some(
    (label) =>
      folded.startsWith(label.toLowerCase()) &&
      !/^[\p{L}\p{M}\p{N}]/u.test(folded.slice(label.length)),
  );
}

/**
 * The sections a repository requires (`rules.requiredSections`) and a live task lacks.
 *
 * A closed or frozen task is not asked: nobody edits it any more.
 */
export function inspectRequiredSections(
  file: string,
  text: string,
  input: {
    readonly required: readonly RequiredSection[] | undefined;
    readonly vocabulary: DocumentVocabulary;
    readonly stage: BacklogStage;
  },
): BacklogFinding[] {
  const { required, vocabulary, stage } = input;
  if (required === undefined || !STATED_STAGES.includes(stage)) return [];
  const headings = sectionHeadings(text);
  const findings: BacklogFinding[] = [];
  for (const requirement of required) {
    const { section, since, basis = 'created', reason, stages } = requirement;
    if (stages !== undefined && !stages.some((asked) => asked === stage)) continue;
    const due = owes(text, requirement, false);
    if (!due.owed) continue;
    if (headings.some(({ heading }) => sectionKeyOf(vocabulary, heading) === section))
      continue;
    const expected = `## ${writtenLabel(vocabulary, section)}`;
    const near = headings.find(({ heading }) =>
      goesOnFrom(heading, vocabulary.labels[section]),
    );
    findings.push({
      file,
      line: near?.line ?? 1,
      token: near?.heading ?? expected,
      reason: 'missing-required-section',
      hint:
        near === undefined
          ? `\`${expected}\` is required of tasks by ${basis} from ${since}${reason === undefined ? '' : ` (${reason})`}; this task ${due.dated}`
          : `«${near.heading}» is not read as the section: write the heading \`${expected}\` alone, and what follows it as text under it`,
      repairable: false,
    });
  }
  return findings;
}
