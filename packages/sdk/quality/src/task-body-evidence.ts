import path from 'node:path';
import { fieldOf, precedes } from './backlog-contract-corpus.ts';
import type { JournalEntry } from './backlog-contract-journal.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import { parseBacklogReference } from './backlog-reference.ts';
import {
  type DocumentVocabulary,
  LABEL_COLON,
  labelPattern,
  labelWithColon,
  TASK_OUTCOME_KEYS,
  writtenLabel,
} from './document-vocabulary.ts';
import type { TaskBodyField, TaskBodyItem } from './task-body.ts';
import { replaceInlineCode } from './task-body-code-spans.ts';
import { isPlaceholderText } from './task-body-evidence-placeholder.ts';

/**
 * Mechanical evidence and transfer rules for ticked task items.
 *
 * Each rule is opt-in by its dated threshold (`taskEvidenceSince`), so historical
 * archives keep their closed words while active work and newly closed records
 * cannot pass on empty, structurally unfinished, duplicated or broken transfer evidence.
 * Every word a rule quotes comes from the vocabulary the task is written in.
 */

const COPY_PASTE_THRESHOLD = 3;
const BACKTICK_SPAN = /`([^`\n]+)`/g;
const MARKDOWN_LINK = /\[[^\]]*\]\(([^)\s]+)\)/g;
const MD_TOKEN = /\S+\.md(?=$|[\s.,;)\]`'"])/;

/** The evidence a list owes under a tick: the plan names what was made, the acceptance how it was checked. */
type EvidenceKey = 'done' | 'verified';

/**
 * Whether a task falls at or after a dated body/evidence threshold by `created` or
 * any journal entry. Shared by both `taskBodySince` and `taskEvidenceSince`.
 */
export function owesTaskRule(
  text: string,
  input: { since: string | undefined; participants: readonly JournalEntry[] },
): boolean {
  const { since } = input;
  if (since === undefined) return false;
  const created = fieldOf(text, 'created');
  if (created !== null && !precedes(created, since)) return true;
  return input.participants.some(
    (entry) => entry.at !== '' && !precedes(entry.at, since),
  );
}

function stripInlineCode(value: string): string {
  return replaceInlineCode(value, () => ' ');
}

function otherKey(key: EvidenceKey): EvidenceKey {
  return key === 'done' ? 'verified' : 'done';
}

/**
 * A field value that opens with a moved or rejected label says the work is not done. Its
 * continuation lines are the parser's `outcomes` of the item, so only the first line is read here.
 */
const OUTCOME_OPENING = new WeakMap<DocumentVocabulary, RegExp>();

function outcomeOpening(vocabulary: DocumentVocabulary): RegExp {
  const known = OUTCOME_OPENING.get(vocabulary);
  if (known !== undefined) return known;
  const built = new RegExp(
    `^(?:- )?(${labelPattern(vocabulary, TASK_OUTCOME_KEYS)})${LABEL_COLON}`,
    'u',
  );
  OUTCOME_OPENING.set(vocabulary, built);
  return built;
}

function inspectEvidenceFieldList(input: {
  file: string;
  itemLine: number;
  expected: EvidenceKey;
  fields: readonly TaskBodyField[];
  requireField: boolean;
  vocabulary: DocumentVocabulary;
}): BacklogFinding[] {
  const { vocabulary } = input;
  const expected = labelWithColon(vocabulary, input.expected);
  const other = labelWithColon(vocabulary, otherKey(input.expected));
  const findings: BacklogFinding[] = [];
  const matching = input.fields.filter((field) => field.key === input.expected);
  if (matching.length === 0) {
    if (input.requireField) {
      findings.push({
        file: input.file,
        line: input.itemLine,
        token: expected,
        reason: 'false-checkbox-evidence',
        hint: input.fields.some((field) => field.key === otherKey(input.expected))
          ? `a ticked item carries \`${other}\` where its list asks for \`${expected}\` — the plan names what was made, the acceptance how it was checked; relabel the evidence or move the item`
          : `a ticked item requires concrete \`${expected}\` evidence on an indented line that starts with the label — add verifiable proof or untick the item`,
        repairable: false,
      });
    }
    return findings;
  }
  if (matching.every((field) => isPlaceholderText(field.value, vocabulary))) {
    findings.push({
      file: input.file,
      line: matching[0]?.line ?? input.itemLine,
      token: expected,
      reason: 'false-checkbox-evidence',
      hint: `\`${expected}\` under a ticked item is empty or a placeholder of the vocabulary — record concrete verifiable evidence, or untick the item`,
      repairable: false,
    });
    return findings;
  }
  const opening = outcomeOpening(vocabulary);
  for (const field of matching) {
    const outcome = opening.exec(field.value)?.[1];
    if (outcome === undefined) continue;
    findings.push(outcomeUnderTick(input.file, field.line, outcome, vocabulary));
  }
  return findings;
}

/** A moved or rejected line under a tick: the vocabulary's own statement that the work is not done. */
function outcomeUnderTick(
  file: string,
  line: number,
  outcome: string,
  vocabulary: DocumentVocabulary,
): BacklogFinding {
  return {
    file,
    line,
    token: `${outcome}:`,
    reason: 'false-checkbox-evidence',
    hint: `a ticked item carries \`${outcome}:\` under it, which says a part of it is not done. Do not tick an unmet item: leave it open, or write the part without a box as \`- ${labelWithColon(vocabulary, 'moved')} … → <task>.md\` or \`- ${labelWithColon(vocabulary, 'rejected')} … — <reason>\``,
    repairable: false,
  };
}

/**
 * Refuses empty or placeholder evidence under `[x]` items and their ticked substeps, and a
 * tick over a moved or rejected line of its own. The meaning of prose is not read: a part
 * not done is written as an outcome of the vocabulary, and only that is a claim of it.
 */
export function inspectFalseCheckboxEvidence(
  file: string,
  items: readonly TaskBodyItem[],
  options: { requireField?: boolean; vocabulary: DocumentVocabulary },
): BacklogFinding[] {
  const { vocabulary } = options;
  const findings: BacklogFinding[] = [];
  for (const item of items) {
    if (item.section !== 'plan' && item.section !== 'acceptance') continue;
    const expected: EvidenceKey = item.section === 'plan' ? 'done' : 'verified';
    if (item.state === 'done') {
      findings.push(
        ...inspectEvidenceFieldList({
          file,
          itemLine: item.line,
          expected,
          fields: item.fields,
          requireField: options.requireField === true,
          vocabulary,
        }),
      );
      for (const outcome of item.outcomes) {
        if (findings.some((finding) => finding.line === outcome.line)) continue;
        findings.push(
          outcomeUnderTick(
            file,
            outcome.line,
            writtenLabel(vocabulary, outcome.key),
            vocabulary,
          ),
        );
      }
    }
    for (const step of item.steps) {
      if (!step.done || step.fields.length === 0) continue;
      findings.push(
        ...inspectEvidenceFieldList({
          file,
          itemLine: step.line,
          expected,
          fields: step.fields,
          requireField: false,
          vocabulary,
        }),
      );
    }
  }
  return findings;
}

/**
 * Refuses byte-identical acceptance evidence repeated across three or more ticked
 * acceptance items in the same task card.
 */
export function inspectCopyPasteEvidence(
  file: string,
  items: readonly TaskBodyItem[],
  vocabulary: DocumentVocabulary,
  minDuplicates = COPY_PASTE_THRESHOLD,
): BacklogFinding[] {
  const verified = labelWithColon(vocabulary, 'verified');
  const groups = new Map<string, number[]>();
  for (const item of items) {
    if (item.section !== 'acceptance' || item.state !== 'done') continue;
    const proof = item.fields
      .filter(
        (field) =>
          field.key === 'verified' && !isPlaceholderText(field.value, vocabulary),
      )
      .map((field) => field.value.trim())
      .join('\n')
      .trim();
    if (proof === '') continue;
    const lines = groups.get(proof);
    if (lines === undefined) groups.set(proof, [item.line]);
    else lines.push(item.line);
  }
  const findings: BacklogFinding[] = [];
  for (const lines of groups.values()) {
    if (lines.length < minDuplicates) continue;
    findings.push({
      file,
      line: lines[minDuplicates - 1] ?? lines[0] ?? 1,
      token: `${lines.length}x ${verified}`,
      reason: 'copy-paste-evidence',
      hint: `${lines.length} ticked acceptance items share byte-identical \`${verified}\` text (lines ${lines.join(', ')}). Write the specific check or assertion that proves each acceptance item`,
      repairable: false,
    });
  }
  return findings;
}

/**
 * The arrow that names a transfer's destination: the first `→` or `->` outside inline code
 * whose stretch up to the next arrow names a `.md` target, or the last arrow when none does.
 *
 * Neither end of the text is safe to read from. An arrow can sit in the condition
 * (a stage change `in-progress → planned` before the target `x.md`), and a reason written on
 * the line after the target can hold one too (a path `A → B` that is not ready).
 */
function transferArrow(text: string): { index: number; length: number } | null {
  const masked = replaceInlineCode(text, (span) => ' '.repeat(span.end - span.start));
  const arrows = [...masked.matchAll(/→|->/g)].flatMap((match) =>
    match.index === undefined ? [] : [{ index: match.index, length: match[0].length }],
  );
  for (const [position, arrow] of arrows.entries()) {
    const stretch = text.slice(
      arrow.index + arrow.length,
      arrows[position + 1]?.index ?? text.length,
    );
    if (extractTransferTarget(stretch) !== null) return arrow;
  }
  return arrows.at(-1) ?? null;
}

function extractTransferTarget(rawTarget: string): string | null {
  for (const match of rawTarget.matchAll(MARKDOWN_LINK)) {
    const target = (match[1] ?? '').trim().replace(/[.,;)]+$/, '');
    if (target.endsWith('.md')) return target;
  }
  for (const match of rawTarget.matchAll(BACKTICK_SPAN)) {
    const target = (match[1] ?? '').trim().replace(/[.,;)]+$/, '');
    if (target.endsWith('.md')) return target;
  }
  const bare = MD_TOKEN.exec(rawTarget);
  return bare?.[0]?.replace(/^[([`'"]+/, '').replace(/[.,;)\]`'"]+$/, '') ?? null;
}

/**
 * The terms a transferred condition is recognised by in its target.
 *
 * Code is compared as written, without the call parentheses and closing punctuation a
 * sentence adds (`pg_notification_queue_usage()` is the same name as
 * `pg_notification_queue_usage`). A symbolic token of prose with a digit in it
 * («T+1/7/14») is kept whole, because splitting it into letters leaves nothing to compare.
 * A word is compared by its stem in every script alike — two letters shorter from six, one
 * from five — so an inflected form in the target still names it; the words the vocabulary
 * lists as never identifying a condition are left out.
 */
function conditionTokens(
  condition: string,
  vocabulary: DocumentVocabulary,
): { code: string[]; words: string[] } {
  const code = new Set<string>();
  for (const match of condition.matchAll(BACKTICK_SPAN)) {
    const term = (match[1] ?? '')
      .trim()
      .toLowerCase()
      .replace(/(?:\(\))?[.,;:]*$/u, '');
    if (term.length >= 3) code.add(term);
  }
  const words = new Set<string>();
  const prose = stripInlineCode(condition).normalize('NFC').toLowerCase();
  for (const raw of prose.split(/\s+/u)) {
    const symbolic = raw.replace(/^[(«"']+|[).,;:»"']+$/gu, '');
    if (symbolic.length >= 4 && /\d/.test(symbolic) && /[+/:]/.test(symbolic))
      words.add(symbolic);
  }
  for (const word of prose.split(/[^\p{L}\p{M}\p{N}_-]+/u)) {
    const letters = [...word];
    if (letters.length < 4 || vocabulary.transferStopWords.has(word)) continue;
    const cut = letters.length >= 6 ? 2 : letters.length === 5 ? 1 : 0;
    words.add(letters.slice(0, letters.length - cut).join(''));
  }
  return { code: [...code], words: [...words] };
}

/**
 * Whether a target carries what was moved into it: it links back to the source, it names a
 * code term of the condition (a name that long is not a coincidence), or it shares two of the
 * condition's terms.
 */
function targetCarriesCondition(
  sourceFile: string,
  condition: string,
  targetText: string,
  vocabulary: DocumentVocabulary,
): boolean {
  const sourceBase = path.basename(sourceFile);
  if (targetText.includes(sourceBase)) return true;
  const { code, words } = conditionTokens(condition, vocabulary);
  const lowered = targetText.normalize('NFC').toLowerCase();
  if (code.some((term) => term.length >= 6 && lowered.includes(term))) return true;
  const tokens = [...code, ...words];
  if (tokens.length === 0) return false;
  const matched = tokens.filter((token) => lowered.includes(token)).length;
  return matched >= Math.min(2, tokens.length);
}

/**
 * Verifies every moved line (`- <moved>: <condition> → <task>.md`) names an existing target
 * task that either links back to the source task or carries the transferred condition.
 */
export function inspectTransferTargets(input: {
  file: string;
  items: readonly TaskBodyItem[];
  taskTexts: ReadonlyMap<string, string>;
  registeredKeys?: readonly string[];
  vocabulary: DocumentVocabulary;
}): BacklogFinding[] {
  const moved = `\`- ${labelWithColon(input.vocabulary, 'moved')}\``;
  const findings: BacklogFinding[] = [];
  const refuse = (line: number, token: string, hint: string) =>
    findings.push({
      file: input.file,
      line,
      token,
      reason: 'broken-transfer-target',
      hint,
      repairable: false,
    });
  const byBasename = new Map<string, { file: string; text: string }[]>();
  for (const [taskFile, text] of input.taskTexts) {
    const base = path.basename(taskFile);
    const list = byBasename.get(base);
    if (list === undefined) byBasename.set(base, [{ file: taskFile, text }]);
    else list.push({ file: taskFile, text });
  }
  const sourceBase = path.basename(input.file);
  for (const item of input.items) {
    if (item.state !== 'moved') continue;
    const arrow = transferArrow(item.text);
    if (arrow === null) {
      refuse(
        item.line,
        item.text,
        `a ${moved} line must name its destination task after \`→ <task>.md\``,
      );
      continue;
    }
    const condition = item.text.slice(0, arrow.index).trim();
    const rawTarget = item.text.slice(arrow.index + arrow.length).trim();
    if (condition === '') {
      refuse(
        item.line,
        item.text,
        `a ${moved} line must state the transferred condition before \`→ <task>.md\``,
      );
      continue;
    }
    const target = extractTransferTarget(rawTarget);
    if (target === null) {
      refuse(
        item.line,
        rawTarget || '→',
        `a ${moved} line must name a \`.md\` task file after \`→\``,
      );
      continue;
    }
    const parsedRef = parseBacklogReference(target);
    if (!parsedRef.ok) {
      refuse(
        item.line,
        target,
        `${moved} target \`${target}\` is not a valid backlog reference: ${parsedRef.refusal.hint}`,
      );
      continue;
    }
    if (parsedRef.reference.kind === 'foreign-task') {
      const repoKey = parsedRef.reference.key;
      if (input.registeredKeys !== undefined && !input.registeredKeys.includes(repoKey))
        refuse(
          item.line,
          target,
          `${moved} targets unregistered repository key ${repoKey}`,
        );
      continue;
    }
    if (parsedRef.reference.kind === 'foreign-path') {
      refuse(
        item.line,
        target,
        `${moved} cross-repository target must name a task (\`${parsedRef.reference.key}:<YYYY-MM-DD-slug>.md\`), not a path`,
      );
      continue;
    }
    const targetBase =
      parsedRef.reference.kind === 'task'
        ? parsedRef.reference.name
        : path.basename(parsedRef.reference.path);
    const matches = byBasename.get(targetBase) ?? [];
    if (matches.length === 0) {
      refuse(
        item.line,
        target,
        `${moved} points to \`${targetBase}\`, which does not exist in this backlog`,
      );
      continue;
    }
    const otherMatches = matches.filter(
      (entry) => path.basename(entry.file) !== sourceBase,
    );
    if (otherMatches.length === 0) {
      refuse(item.line, target, `${moved} points back to the same task (${targetBase})`);
      continue;
    }
    if (
      !otherMatches.some((entry) =>
        targetCarriesCondition(input.file, condition, entry.text, input.vocabulary),
      )
    )
      refuse(
        item.line,
        targetBase,
        `target task \`${targetBase}\` neither links back to \`${sourceBase}\` nor carries the transferred condition`,
      );
  }
  return findings;
}
