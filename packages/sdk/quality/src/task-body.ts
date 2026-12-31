/**
 * The body of a task, read as the two promises it makes.
 *
 * A task keeps its checkboxes in two lists and nowhere else: the plan says what
 * the executor did, the acceptance says what the requester accepted. Under a
 * box the evidence travels as labelled lines — where the result is, how it was
 * checked, what was done differently, what the rollout has to confirm — so a
 * tick and its proof sit side by side instead of in a report further down that
 * nobody compares with the tick. Work not done is a line without a box: moved
 * elsewhere, or rejected with its reason.
 *
 * The words of that markup belong to the vocabulary the repository declares
 * (`document-vocabulary.ts`); this module reads canonical keys and never a word of
 * its own. It only reads. Which of those shapes a repository owes, and from when,
 * is decided where findings are made; a project that keeps a check of its own reads
 * the same items rather than a line pattern of its own.
 */
import { proseMask } from '../../src/markdown-fence.ts';
import {
  type DocumentVocabulary,
  LABEL_COLON,
  labelKeyOf,
  labelPattern,
  sectionKeyOf,
  TASK_FIELD_KEYS,
  TASK_OUTCOME_KEYS,
  type TaskFieldKey,
  type TaskOutcomeKey,
  type TaskSectionKey,
} from './document-vocabulary.ts';
import { type BodyLines, bodyLines } from './task-body-lines.ts';

/**
 * Where a list sits. Anything that is none of the known sections is `other`.
 *
 * A list sits in the section of the nearest `##` above it, or a `#`: a `###` under
 * the plan is a part of the plan and is read as the plan. That is the reading of a
 * person scanning the document, and of every consumer that splits a task by its
 * `##`, so the gate and the panels cannot answer differently for the same box.
 */
export type TaskBodySection = TaskSectionKey | 'other';

export type TaskBodyItemState = 'open' | 'done' | 'moved' | 'rejected';

export interface TaskBodyField {
  /** What the field is, by canonical key: what was made, how it was checked, what differs, what the rollout confirms. */
  readonly key: TaskFieldKey;
  /** The text after the label, with its continuation lines joined by newlines. */
  readonly value: string;
  readonly line: number;
}

export interface TaskBodyStep {
  readonly done: boolean;
  readonly text: string;
  readonly line: number;
  /** Fields indented under this step: they prove the step, never the item above it. */
  readonly fields: readonly TaskBodyField[];
}

export interface TaskBodyItem {
  readonly section: TaskBodySection;
  /** The nearest heading above the item, of any level, as written. */
  readonly heading: string;
  /** The `##` (or `#`) heading that decides `section`, as written; empty before the first one. */
  readonly sectionHeading: string;
  readonly state: TaskBodyItemState;
  /**
   * The item's first line after its marker. A moved or rejected line carries its indented
   * continuation lines too, joined with single spaces: its destination or reason is often
   * written on the next line, and a reader of the first line alone lost it.
   */
  readonly text: string;
  readonly line: number;
  readonly fields: readonly TaskBodyField[];
  readonly steps: readonly TaskBodyStep[];
  /**
   * Moved or rejected lines indented under the item, where they say that a part of it is not
   * done: a structural statement of the vocabulary, which a tick above it contradicts.
   */
  readonly outcomes: readonly { readonly key: TaskOutcomeKey; readonly line: number }[];
}

export interface TaskBody {
  /** Every checkbox item and every moved or rejected line, in document order. */
  readonly items: readonly TaskBodyItem[];
}

/**
 * What a `##` heading makes of the lists under it; a name outside the vocabulary is `other`.
 *
 * The vocabulary is exact on purpose. A body has two lists, and a heading that merely
 * resembles one (steps, criteria, a plan of works) would put a third kind of list on the
 * same footing as the two a tick is a promise in. A consumer that wants to recognise looser
 * names for its own navigation does so on top of this, and leaves the gate on the names the
 * vocabulary declares.
 */
export function taskBodySectionOf(
  heading: string,
  vocabulary: DocumentVocabulary,
): TaskBodySection {
  return sectionKeyOf(vocabulary, heading) ?? 'other';
}

/** The headings that begin a section of a task, outside code, with the line each stands on. */
export function sectionHeadings(text: string): { heading: string; line: number }[] {
  const { lines, offset } = bodyLines(text);
  const prose = proseMask(lines);
  return lines.flatMap((line, index) => {
    const title = prose[index] ? HEADING.exec(line) : null;
    return title === null || (title[1] ?? '').length > 2
      ? []
      : [{ heading: title[2] ?? '', line: index + offset + 1 }];
  });
}

/** Scripts written without spaces between words, where a label is found inside a run of letters. */
const UNSPACED =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]+$/u;

/** Whether `heading` names `label`: as a whole run of words, or anywhere in an unspaced script. */
function namesLabel(heading: string, label: string): boolean {
  const folded = label.toLowerCase();
  if (UNSPACED.test(folded)) return heading.includes(folded);
  let from = heading.indexOf(folded);
  while (from !== -1) {
    const before = heading.charAt(from - 1);
    const after = heading.charAt(from + folded.length);
    if (!/[\p{L}\p{M}]/u.test(before) && !/[\p{L}\p{M}]/u.test(after)) return true;
    from = heading.indexOf(folded, from + 1);
  }
  return false;
}

/**
 * Whether one heading names both lists (a plan and acceptance in one title).
 *
 * The two lists are two promises with two kinds of proof under a tick, so one heading
 * cannot hold both: its boxes belong to neither. Only a heading that is not itself a
 * section can share them.
 */
export function sharesPlanAndAcceptance(
  heading: string,
  vocabulary: DocumentVocabulary,
): boolean {
  if (taskBodySectionOf(heading, vocabulary) !== 'other') return false;
  const folded = heading.normalize('NFC').toLowerCase();
  const names = (section: 'plan' | 'acceptance') =>
    vocabulary.labels[section].some((label) => namesLabel(folded, label));
  return names('plan') && names('acceptance');
}

const ITEM = /^- \[([ xX])\][ \t]+(.*)$/;
const STEP = /^([ \t]{2,})- \[([ xX])\][ \t]+(.*)$/;
const HEADING = /^(#{1,6})[ \t]+(.*?)[ \t#]*$/;

/** The two line patterns a vocabulary contributes, built once per vocabulary. */
interface VocabularyPatterns {
  unboxed: RegExp;
  field: RegExp;
  indentedOutcome: RegExp;
}
const PATTERNS = new WeakMap<DocumentVocabulary, VocabularyPatterns>();

function patternsOf(vocabulary: DocumentVocabulary): VocabularyPatterns {
  const known = PATTERNS.get(vocabulary);
  if (known !== undefined) return known;
  const built = {
    unboxed: new RegExp(
      `^- (${labelPattern(vocabulary, TASK_OUTCOME_KEYS)})${LABEL_COLON}[ \\t]*(.*)$`,
      'u',
    ),
    field: new RegExp(
      `^([ \\t]{2,})(${labelPattern(vocabulary, TASK_FIELD_KEYS)})${LABEL_COLON}[ \\t]*(.*)$`,
      'u',
    ),
    indentedOutcome: new RegExp(
      `^[ \\t]{2,}(?:- )?(${labelPattern(vocabulary, TASK_OUTCOME_KEYS)})${LABEL_COLON}`,
      'u',
    ),
  };
  PATTERNS.set(vocabulary, built);
  return built;
}

/** An open box written inside a fenced block, which the lists of a body deliberately do not read. */
const FENCED_OPEN_BOX = /^[ \t]*[-*+] \[ \][ \t]+(.*)$/;

/**
 * The open boxes quoted inside fenced blocks, with the line each one is on.
 *
 * A fenced block is not a list of the task, so `parseTaskBody` skips it. In a closed record
 * such a box is still read by whoever searches the archive for `- [ ]`, as a criterion the
 * work left unmet, and the quoted list of someone else's criteria is exactly where it hides.
 */
export function fencedOpenBoxes(text: string): { line: number; text: string }[] {
  const { lines, offset } = bodyLines(text);
  const prose = proseMask(lines);
  const boxes: { line: number; text: string }[] = [];
  lines.forEach((line, index) => {
    if (prose[index]) return;
    const match = FENCED_OPEN_BOX.exec(line);
    if (match) boxes.push({ line: index + offset + 1, text: match[1] ?? '' });
  });
  return boxes;
}

interface OpenItem {
  section: TaskBodySection;
  heading: string;
  sectionHeading: string;
  state: TaskBodyItemState;
  text: string;
  line: number;
  fields: TaskBodyField[];
  steps: TaskBodyStep[];
  outcomes: { key: TaskOutcomeKey; line: number }[];
}

/**
 * Read the lists of a task body, in the words of `vocabulary`. A `#` or `##` heading starts
 * a section; a deeper one only titles what is under it and leaves the section it is in.
 */
export function parseTaskBody(text: string, vocabulary: DocumentVocabulary): TaskBody {
  return taskBodyOf(bodyLines(text), vocabulary);
}

/** The same, from the lines of a body somebody has already taken out of the document. */
export function taskBodyOf(body: BodyLines, vocabulary: DocumentVocabulary): TaskBody {
  const { lines, offset } = body;
  const prose = proseMask(lines);
  const {
    unboxed: UNBOXED,
    field: FIELD,
    indentedOutcome: INDENTED_OUTCOME,
  } = patternsOf(vocabulary);
  const items: OpenItem[] = [];
  let heading = '';
  let sectionHeading = '';
  let section: TaskBodySection = 'other';
  let current: OpenItem | null = null;
  let field: {
    key: TaskFieldKey;
    value: string[];
    line: number;
    owner: { fields: TaskBodyField[] };
  } | null = null;
  /* The last step of the current item and its indent: a field indented deeper belongs to it. */
  let step: { indent: number; fields: TaskBodyField[] } | null = null;
  const closeField = () => {
    if (field !== null) {
      field.owner.fields.push({
        key: field.key,
        value: field.value.join('\n').trim(),
        line: field.line,
      });
    }
    field = null;
  };
  lines.forEach((line, index) => {
    const at = index + offset + 1;
    if (!prose[index]) return;
    const title = HEADING.exec(line);
    if (title) {
      closeField();
      current = null;
      heading = title[2] ?? '';
      if ((title[1] ?? '').length <= 2) {
        sectionHeading = heading;
        section = taskBodySectionOf(heading, vocabulary);
      }
      return;
    }
    const box = ITEM.exec(line);
    const outcome = box ? null : UNBOXED.exec(line);
    if (box || outcome) {
      closeField();
      current = {
        section,
        heading,
        sectionHeading,
        state: box
          ? box[1] === ' '
            ? 'open'
            : 'done'
          : (labelKeyOf(vocabulary, TASK_OUTCOME_KEYS, outcome?.[1] ?? '') ?? 'rejected'),
        text: (box ? box[2] : outcome?.[2]) ?? '',
        line: at,
        fields: [],
        steps: [],
        outcomes: [],
      };
      items.push(current);
      step = null;
      return;
    }
    if (current === null) return;
    const stepLine = STEP.exec(line);
    if (stepLine) {
      closeField();
      const fields: TaskBodyField[] = [];
      current.steps.push({
        done: stepLine[2] !== ' ',
        text: stepLine[3] ?? '',
        line: at,
        fields,
      });
      step = { indent: (stepLine[1] ?? '').length, fields };
      return;
    }
    const labelled = FIELD.exec(line);
    const fieldKey = labelled
      ? labelKeyOf(vocabulary, TASK_FIELD_KEYS, labelled[2] ?? '')
      : null;
    if (labelled && fieldKey !== null) {
      closeField();
      const indent = (labelled[1] ?? '').length;
      field = {
        key: fieldKey,
        value: [labelled[3] ?? ''],
        line: at,
        owner: step !== null && indent > step.indent ? step : current,
      };
      return;
    }
    if (/^[ \t]{2,}\S/.test(line)) {
      const outcome = INDENTED_OUTCOME.exec(line);
      const key = labelKeyOf(vocabulary, TASK_OUTCOME_KEYS, outcome?.[1] ?? '');
      if (key !== null) current.outcomes.push({ key, line: at });
      if (field !== null) field.value.push(line.trim());
      else if (current.state === 'moved' || current.state === 'rejected')
        current.text = `${current.text} ${line.trim()}`.trim();
      return;
    }
    if (line.trim() === '') return;
    closeField();
    current = null;
  });
  closeField();
  return { items };
}
