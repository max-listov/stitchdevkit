import { z } from 'zod';
import { proseMask } from '../../src/markdown-fence.ts';
import {
  type DocumentVocabulary,
  LABEL_COLON,
  labelPattern,
  READY_VOCABULARY_NAMES,
  readyVocabularies,
  sectionKeyOf,
  TASK_FIELD_KEYS,
  TASK_OUTCOME_KEYS,
  vocabularyDeclarationLine,
} from './document-vocabulary.ts';
import { stripJsonc } from './jsonc.ts';
import { bodyLines } from './task-body-lines.ts';

/**
 * What a repository that reads task bodies without a declared vocabulary is told.
 *
 * The answer is never a vocabulary chosen for it. A body is read in the words the passport
 * declares, so a missing declaration stops the reading and names the line to add. What the
 * corpus is already written with only decides how exact that line can be: when every label
 * the bodies carry belongs to one ready vocabulary, the refusal names it and `--write` adds it
 * to the passport; when the labels belong to several or to none, the refusal lists the ready
 * vocabularies and leaves the choice to the repository.
 */

const HEADING = /^#{1,2}[ \t]+(.*?)[ \t#]*$/;

interface ReadyPatterns {
  readonly vocabulary: DocumentVocabulary;
  readonly field: RegExp;
  readonly outcome: RegExp;
  readonly journal: RegExp;
}

function readyPatterns(): ReadyPatterns[] {
  return readyVocabularies().map((vocabulary) => ({
    vocabulary,
    field: new RegExp(
      `^[ \\t]{2,}(${labelPattern(vocabulary, TASK_FIELD_KEYS)})${LABEL_COLON}`,
      'u',
    ),
    outcome: new RegExp(
      `^- (${labelPattern(vocabulary, TASK_OUTCOME_KEYS)})${LABEL_COLON}`,
      'u',
    ),
    journal: new RegExp(
      `^(?:#{2,3}\\s+(${labelPattern(vocabulary, ['slice', 'audit'])})\\s+(?:№\\s*)?\\d|##\\s+(${labelPattern(vocabulary, ['epochSummary', 'epochReleases'])})(?=\\s|$))`,
      'u',
    ),
  }));
}

/**
 * The ready vocabularies every label of `texts` belongs to.
 *
 * A label is a `#`/`##` heading that names a section, an indented field label, a moved or
 * rejected line, or a journal heading, in the words of any ready vocabulary. `consistent` holds the vocabularies
 * that own all of them; `labels` counts the distinct labels found, so an empty answer over a
 * corpus with labels (they belong to no single vocabulary) is told from one with none.
 */
/**
 * The one ready vocabulary that owns every label of a corpus, or `null` when none or several do:
 * the single answer `backlog --write` and the update's passport migration both declare.
 */
export function owningVocabulary(corpus: {
  consistent: readonly string[];
}): string | null {
  const { consistent } = corpus;
  const [only] = consistent;
  return consistent.length === 1 && only !== undefined ? only : null;
}

export function vocabulariesOfCorpus(texts: Iterable<string>): {
  consistent: string[];
  labels: number;
} {
  const patterns = readyPatterns();
  const owners = new Map<string, Set<string>>();
  const own = (label: string, name: string) => {
    const set = owners.get(label) ?? new Set<string>();
    set.add(name);
    owners.set(label, set);
  };
  for (const text of texts) {
    const { lines } = bodyLines(text);
    const prose = proseMask(lines);
    lines.forEach((line, index) => {
      if (!prose[index]) return;
      const heading = HEADING.exec(line)?.[1];
      for (const { vocabulary, field, outcome, journal } of patterns) {
        const journalMatch = journal.exec(line);
        const journalLabel = journalMatch?.[1] ?? journalMatch?.[2];
        if (journalLabel !== undefined) own(`journal:${journalLabel}`, vocabulary.name);
        if (heading !== undefined && sectionKeyOf(vocabulary, heading) !== null)
          own(`section:${heading.trim().toLowerCase()}`, vocabulary.name);
        const fieldLabel = field.exec(line)?.[1];
        if (fieldLabel !== undefined) own(`field:${fieldLabel}`, vocabulary.name);
        const outcomeLabel = outcome.exec(line)?.[1];
        if (outcomeLabel !== undefined) own(`outcome:${outcomeLabel}`, vocabulary.name);
      }
    });
  }
  const consistent =
    owners.size === 0
      ? []
      : READY_VOCABULARY_NAMES.filter((name) =>
          [...owners.values()].every((names) => names.has(name)),
        );
  return { consistent, labels: owners.size };
}

/**
 * The hint of a reader that has no vocabulary: the exact line when one ready vocabulary fits.
 * `subject` names what was to be read; `writes` says that `backlog --write` adds the line,
 * which is true only where the backlog check itself owes it.
 */
export function undeclaredVocabularyHint(
  corpus: { consistent: readonly string[]; labels: number },
  passportFile: string,
  options: { subject?: string; writes?: boolean } = {},
): string {
  const subject = options.subject ?? 'task bodies';
  const [only] = corpus.consistent;
  if (corpus.consistent.length === 1 && only !== undefined)
    return `${subject} are read in the vocabulary the passport declares, and ${passportFile} declares none. Every label they carry belongs to the ready vocabulary «${only}»: declare ${vocabularyDeclarationLine(only)} in ${passportFile}${options.writes === false ? '' : ' (`devkit-quality backlog --write` adds it)'}`;
  const found =
    corpus.labels === 0
      ? 'no label of a ready vocabulary was found in them'
      : 'their labels belong to no single ready vocabulary';
  return `${subject} are read in the vocabulary the passport declares, and ${passportFile} declares none; ${found}. Declare one in ${passportFile}: a ready vocabulary (${READY_VOCABULARY_NAMES.map((name) => vocabularyDeclarationLine(name)).join(' or ')}) or an object of labels for a language of your own under "rules": { "vocabulary": { … } }`;
}

/**
 * The passport text with `rules.vocabulary` set to `name`, or `null` when the text cannot be
 * changed by insertion alone.
 *
 * The passport is edited as text, one line inserted where `rules` opens (or a `rules` block
 * before the closing brace), so its comments, order and formatting stay as written. The result
 * is accepted only when it reads back as the same declaration with that one key added.
 */
export function passportDeclaringVocabulary(text: string, name: string): string | null {
  const record = readObject(text);
  if (record === null) return null;
  const rules = record.rules;
  const ruleRecord = ObjectSchema.safeParse(rules);
  const value = JSON.stringify(name);
  /* A passport written on one line stays on one line; a pretty one gets a line of its own. */
  const pretty = text.trimEnd().includes('\n');
  let candidate: string | null = null;
  if (rules === undefined) {
    const close = text.lastIndexOf('}');
    if (close === -1) return null;
    const head = text.slice(0, close).replace(/\s*$/, '');
    const comma = head.endsWith('{') ? '' : ',';
    candidate = pretty
      ? `${head}${comma}\n  "rules": {\n    "vocabulary": ${value}\n  }\n${text.slice(close)}`
      : `${head}${comma}"rules":{"vocabulary":${value}}${text.slice(close)}`;
  } else if (ruleRecord.success) {
    const opening = /"rules"[ \t]*:[ \t]*\{/.exec(text);
    if (opening === null) return null;
    const at = opening.index + opening[0].length;
    const rest = text.slice(at);
    const lineStart = text.lastIndexOf('\n', opening.index) + 1;
    const indent = /^[ \t]*/.exec(text.slice(lineStart))?.[0] ?? '';
    const empty = /^\s*\}/.test(rest);
    const child = /^[ \t]*\n([ \t]+)\S/.exec(rest)?.[1];
    if (!pretty || (child === undefined && !empty))
      candidate = `${text.slice(0, at)}"vocabulary":${value}${empty ? '' : ','}${rest}`;
    else if (empty)
      candidate = `${text.slice(0, at)}\n${indent}  "vocabulary": ${value}\n${indent}${rest.replace(/^\s*/, '')}`;
    else candidate = `${text.slice(0, at)}\n${child}"vocabulary": ${value},${rest}`;
  }
  if (candidate === null) return null;
  const after = readObject(candidate);
  const expected = {
    ...record,
    rules: { ...(ruleRecord.success ? ruleRecord.data : {}), vocabulary: name },
  };
  const sameKeys = (value: unknown) => JSON.stringify(sortedKeys(value));
  return after !== null && sameKeys(after) === sameKeys(expected) ? candidate : null;
}

const ObjectSchema = z.record(z.string(), z.unknown());

/** The passport text read as a JSON object, or `null` when it is not one. */
function readObject(text: string): Record<string, unknown> | null {
  let read: unknown;
  try {
    read = JSON.parse(stripJsonc(text));
  } catch {
    // tolerates: unreadable text is refused by the passport's own reader; nothing is repaired here.
    return null;
  }
  const parsed = ObjectSchema.safeParse(read);
  return parsed.success && !Array.isArray(read) ? parsed.data : null;
}

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, sortedKeys(entry)]),
  );
}
