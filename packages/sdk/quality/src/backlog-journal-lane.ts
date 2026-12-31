import { FENCE, fieldOf, precedes } from './backlog-contract-corpus.ts';
import {
  authorlessConversion,
  executorProseRepair,
  type JournalEntry,
  repeatedRefLine,
  unanswerableHandovers,
  unbackedImplementedRows,
} from './backlog-contract-journal.ts';
import type {
  BacklogContractSettings,
  BacklogFinding,
} from './backlog-contract-schema.ts';
import type { BacklogStage } from './backlog-reference.ts';
import { declaredVocabulary, writtenLabel } from './document-vocabulary.ts';

/** Journal repairs and dated handoff observations; lifecycle is checked by the file owner. */
export function inspectBacklogJournalLane(input: {
  file: string;
  text: string;
  lines: string[];
  entries: readonly JournalEntry[];
  stage: BacklogStage | undefined;
  settings: BacklogContractSettings;
}) {
  const { file, text, lines, entries, stage, settings } = input;
  const findings: BacklogFinding[] = [];
  const unsettleable: BacklogFinding[] = [];
  let changed = false;
  let executor: string | null = null;
  let authorless = false;
  if (stage !== undefined || entries.length > 0) {
    const workers = entries.map((entry) => entry.who).filter((who) => who !== '');
    if (workers.length > 0) executor = workers.join('; ');
    const created = fieldOf(text, 'created');
    const refusable =
      settings.executorProseSince !== undefined &&
      !(created !== null && precedes(created, settings.executorProseSince));
    const headerEnd = FENCE.test(lines[0] ?? '')
      ? lines.findIndex((line, index) => index > 0 && FENCE.test(line))
      : -1;
    for (let index = headerEnd - 1; index >= 1; index -= 1) {
      if (repeatedRefLine(lines, index)) {
        lines.splice(index, 1);
        changed = true;
        continue;
      }
      const repair = executorProseRepair(lines, index);
      if (repair === null) continue;
      lines.splice(index, 1, ...repair.lines);
      changed = true;
      (refusable ? findings : unsettleable).push({
        file,
        line: index + 1,
        token: repair.written,
        reason: 'executor-prose',
        hint: refusable
          ? `${repair.written} is one string holding three facts, and reading it back apart is what made two spellings of one address possible. Written as harness, model and address it cannot drift; \`--write\` converts it`
          : `${repair.written} predates this repository's threshold for named executor fields, so it is named rather than refused; \`--write\` converts it`,
        repairable: true,
      });
    }
    const rawLines = text.split('\n');
    const rawHeaderEnd = FENCE.test(rawLines[0] ?? '')
      ? rawLines.findIndex((line, index) => index > 0 && FENCE.test(line))
      : -1;
    const rawHeaderLines = rawHeaderEnd > 0 ? rawLines.slice(0, rawHeaderEnd) : [];
    /* A closed task has been answered: its journal is history, and nobody is waiting for a place to write to. */
    const handoverRefusable =
      stage !== 'done' &&
      settings.handoverAddressSince !== undefined &&
      !(created !== null && precedes(created, settings.handoverAddressSince));
    for (const handover of unanswerableHandovers(entries)) {
      const at = rawHeaderLines.findIndex(
        (line, index) =>
          index > 0 && new RegExp(`^\\s*title:\\s*"?${handover.title}"?\\s*$`).test(line),
      );
      (handoverRefusable ? findings : unsettleable).push({
        file,
        line: at === -1 ? 1 : at + 1,
        token: handover.title,
        reason: 'unanswerable-handover',
        hint: handoverRefusable
          ? `the entry that hands this task over names ${handover.title} in \`title\`, which is a name to read rather than a place to answer — the receiver finishes the work and has nowhere to send the result. Write it as \`address\`; a handover with no address is not repairable here, because the sender's address is a fact this side must not invent`
          : `the entry that hands this task over names ${handover.title} in \`title\` rather than an address, and ${stage === 'done' ? 'the task is closed' : "predates this repository's threshold for answerable handovers"}, so it is named rather than refused — the sender's address is a fact this side must not invent, and there is nothing to repair`,
        repairable: false,
      });
    }
    /* Without a declared vocabulary the body is not read; the contract names the declaration once. */
    const vocabulary = declaredVocabulary(settings.vocabulary);
    const lists =
      vocabulary === null
        ? ''
        : `\`## ${writtenLabel(vocabulary, 'plan')}\` or \`## ${writtenLabel(vocabulary, 'acceptance')}\``;
    for (const row of vocabulary === null
      ? []
      : unbackedImplementedRows({
          participants: entries,
          stage,
          since: settings.implementedRoleSince,
          text,
          allowBlockedPlannedReturn: true,
          vocabulary,
        })) {
      const journal = rawHeaderLines.flatMap((line, index) =>
        index > 0 && /^\s*- role:/.test(line) ? [index + 1] : [],
      );
      findings.push({
        file,
        line: journal[row.index] ?? 1,
        token: 'implemented',
        reason: 'implemented-without-work',
        hint:
          stage === 'done'
            ? `the journal says the work was implemented on ${row.at}, while the closed task in done/ carries no closed \`[x]\` item in ${lists}. Record the closed plan/acceptance items with their evidence`
            : `the journal says the work was done on ${row.at}, while the task is in ${stage} with no closed plan box${
                stage === 'planned'
                  ? ' and no machine blocker (`waiting-on`, `depends-on`, or `release-requirements`)'
                  : ''
              }. A change of its text is \`edited\`; the journal is append-only, so the task takes a closed plan box, a machine blocker for an external pause in \`planned\`, or moves to \`in-progress\``,
        repairable: false,
      });
    }
    if (
      authorlessConversion({
        participants: entries,
        created: fieldOf(text, 'created'),
        requiredParticipantRoles: settings.requiredParticipantRoles,
        stage,
      })
    ) {
      authorless = true;
    }
  }
  return { findings, unsettleable, changed, executor, authorless };
}
