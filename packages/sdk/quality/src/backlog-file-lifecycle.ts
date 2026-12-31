import { inspectCategory } from './backlog-category.ts';
import { participantsOf } from './backlog-contract-journal.ts';
import {
  inspectLifecycle,
  inspectResponsibility,
} from './backlog-contract-requirements.ts';
import type { FileScan } from './backlog-file-scan.ts';
import { inspectBacklogJournalLane } from './backlog-journal-lane.ts';
import { inspectPriority } from './backlog-priority.ts';
import type { BacklogStage } from './backlog-reference.ts';
import { inspectReleaseRequirements } from './backlog-release-requirements.ts';
import { inspectTaskChecks } from './backlog-task-checks.ts';
import { inspectTaskFootprint } from './backlog-task-footprint.ts';
import { inspectTaskStatement } from './backlog-task-statement.ts';
import { declaredVocabulary } from './document-vocabulary.ts';
import { inspectTaskBody } from './task-body-contract.ts';
import { STATED_STAGES } from './task-header-fields.ts';
import { inspectOwnerWitness } from './task-owner-witness.ts';
import { inspectRequiredSections } from './task-sections.ts';

type Entries = ReturnType<typeof participantsOf>;

/** What the journal and the lifecycle lanes learned, for the rules that follow them. */
interface LifecycleReading {
  readonly stage: BacklogStage | undefined;
  readonly entries: Entries;
  readonly executor: string | null;
  readonly authorless: boolean;
}

/** The journal lane rewrites lines too, so it runs before the repairs are collected. */
export function inspectLifecycleLanes(scan: FileScan): LifecycleReading {
  const { file, text } = scan;
  const stage = scan.location.kind === 'task' ? scan.location.stage : undefined;
  const entries = participantsOf(scan.frontmatter);
  const journal = inspectBacklogJournalLane({
    file,
    text,
    lines: scan.lines,
    entries,
    stage,
    settings: scan.settings,
  });
  scan.findings.push(...journal.findings);
  scan.unsettleable.push(...journal.unsettleable);
  scan.changed ||= journal.changed;
  if (stage) scan.findings.push(...inspectLifecycle(file, text, stage));
  return { stage, entries, executor: journal.executor, authorless: journal.authorless };
}

/** What a task owes beyond its header: requirements, priority, footprint, body, responsibility. */
export function inspectTaskObligations(scan: FileScan, reading: LifecycleReading): void {
  const { file, text, settings, inClosedRecord } = scan;
  // Header syntax already has a diagnostic and, when possible, a quoting repair.
  // Do not add an unrepairable second finding for the same unreadable document.
  const brokenHeader = scan.findings.some(
    ({ reason }) =>
      reason === 'frontmatter-unparseable' || reason === 'duplicate-frontmatter-key',
  );
  if (scan.isTask && !brokenHeader)
    scan.findings.push(...inspectReleaseRequirements(file, text));
  if (scan.isTask && !brokenHeader) {
    const category = inspectCategory({
      file,
      text: scan.lines.join('\n'),
      closedRecord: inClosedRecord,
    });
    if (category.finding) scan.findings.push(category.finding);
    if (category.repair) {
      scan.lines[category.repair.index] = category.repair.line;
      scan.changed = true;
    }
    /* Read from the lines as the header repairs left them, so the index is theirs. */
    const priority = inspectPriority({
      file,
      text: scan.lines.join('\n'),
      closedRecord: inClosedRecord,
    });
    if (priority.finding)
      (inClosedRecord ? scan.unsettleable : scan.findings).push(priority.finding);
    if (priority.repair) {
      scan.lines[priority.repair.index] = priority.repair.line;
      scan.changed = true;
    }
  }
  if (scan.isTask) scan.findings.push(...inspectTaskFootprint(file, text));
  if (scan.isTask && !brokenHeader) scan.findings.push(...inspectTaskChecks(file, text));
  const { stage } = reading;
  if (stage && STATED_STAGES.includes(stage) && !brokenHeader)
    scan.findings.push(...inspectTaskStatement(file, text));
  if (stage) {
    /* Without a declared vocabulary the body is not read; the contract names the declaration once. */
    const vocabulary = declaredVocabulary(settings.vocabulary);
    if (vocabulary !== null && STATED_STAGES.includes(stage) && !brokenHeader)
      scan.findings.push(
        ...inspectOwnerWitness(file, text, vocabulary, settings.ownerNames ?? []),
      );
    if (vocabulary !== null && !brokenHeader)
      scan.findings.push(
        ...inspectRequiredSections(file, text, {
          required: settings.requiredSections,
          vocabulary,
          stage,
        }),
      );
    if (vocabulary !== null)
      scan.findings.push(
        ...inspectTaskBody(file, text, {
          since: settings.taskBodySince,
          evidenceSince: settings.taskEvidenceSince,
          participants: reading.entries,
          closedRecord: inClosedRecord,
          vocabulary,
        }),
      );
    for (const finding of inspectResponsibility(file, text, {
      registeredKeys: settings.registeredKeys,
      repositoryKey: settings.repositoryKey,
      requiredFields: settings.requiredFields,
      requiredParticipantRoles: settings.requiredParticipantRoles,
      stage,
      closedRecord: inClosedRecord,
    })) {
      // Historical placement is preserved; lifecycle requirements remain enforceable.
      (inClosedRecord &&
      [
        'implementation-repository-is-this-repository',
        'missing-required-participant-role',
      ].includes(finding.reason)
        ? scan.unsettleable
        : scan.findings
      ).push(finding);
    }
  }
}
