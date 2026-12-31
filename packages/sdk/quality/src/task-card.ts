import { isMap, isNode, isScalar } from 'yaml';
import { z } from 'zod';
import { splitFrontmatter } from '../../src/frontmatter.ts';
import { proseMask } from '../../src/markdown-fence.ts';
import {
  type BacklogStage,
  BacklogStageSchema,
  splitReferenceValue,
} from './backlog-reference.ts';
import type { DocumentVocabulary } from './document-vocabulary.ts';
import { splitExecutorProse } from './executor-prose.ts';
import { releaseRequirementsOf } from './release-requirements.ts';
import { type TaskBodyItem, taskBodyOf } from './task-body.ts';
import { type BodyLines, bodyLines } from './task-body-lines.ts';
import {
  type TaskCard,
  type TaskCardError,
  type TaskCardParticipant,
  TaskCardParticipantSchema,
  type TaskProgress,
} from './task-card-schema.ts';
import { TASK_CATEGORY_REPLACEMENTS, TaskCategorySchema } from './task-category.ts';
import { type TaskCheck, TaskChecksSchema } from './task-check.ts';
import { TaskFootprintSchema } from './task-footprint.ts';
import { mendTaskHeader, type TaskHeader, taskHeaderOf } from './task-header.ts';
import { type PlainHeader, readPlainHeader } from './task-header-plain.ts';
import { TASK_PRIORITY_REPLACEMENTS, TaskPrioritySchema } from './task-priority.ts';
import { plainTaskRelations, taskRelationsOf } from './task-relations.ts';
import { taskWaitingOnOf } from './task-waiting-on.ts';

interface TaskCardInput {
  /** Where the text stands; its directories name the stage or the recipient. Never opened. */
  readonly file: string;
  readonly text: string;
  /** The words of the body, as the repository declares them; `null` leaves `progress` unread. */
  readonly vocabulary: DocumentVocabulary | null;
}

const HeaderSchema = z.record(z.string(), z.unknown());
const FIRST_HEADING = /^#[ \t]+(.*?)[ \t#]*$/;

function placeOf(file: string): {
  name: string;
  stage: BacklogStage | null;
  outboxRecipient: string | null;
} {
  const segments = file.split(/[\\/]/);
  const [folder = '', parent = '', name = file] = ['', '', ...segments].slice(-3);
  if (folder === 'outbox') return { name, stage: null, outboxRecipient: parent || null };
  const stage = BacklogStageSchema.safeParse(parent);
  return { name, stage: stage.success ? stage.data : null, outboxRecipient: null };
}

/** Reads the fields of one header, and keeps every value that is there and is not what it should be. */
class HeaderFields {
  readonly errors: TaskCardError[] = [];
  readonly values: Record<string, unknown>;
  readonly #header: TaskHeader | null;
  /** Read without YAML, so it holds no comment and nothing was cut. */
  readonly #plain: boolean;

  /** `missing` says why there is no header, `written` is the header as the file has it, `header` the one its fields are read from. */
  constructor(
    missing: 'header-absent' | 'header-unclosed',
    written: TaskHeader | null,
    header: TaskHeader | null,
    plain: PlainHeader | null,
  ) {
    this.#header = header;
    this.#plain = plain !== null;
    this.values = {};
    if (written === null || header === null) {
      this.errors.push({
        reason: missing,
        field: null,
        line: 1,
        message:
          missing === 'header-absent'
            ? 'the file has no header'
            : 'the header opens with --- and no line closes it',
      });
      return;
    }
    if (plain !== null) {
      this.values = plain.values;
      return;
    }
    const { document, lines } = written;
    for (const problem of [...document.errors, ...document.warnings])
      this.errors.push({
        reason: 'header-invalid',
        field: null,
        line: lines.linePos(problem.pos[0]).line + 1,
        message: problem.message,
      });
    try {
      const read = HeaderSchema.safeParse(
        header.document.toJS({ maxAliasCount: 100 }) ?? {},
      );
      if (read.success) this.values = read.data;
      else this.#refuse(null, 'the header is not a mapping of fields');
    } catch (error) {
      this.#refuse(null, error instanceof Error ? error.message : String(error));
    }
  }

  #pair(field: string | null) {
    const contents = this.#header?.document.contents;
    return isMap(contents)
      ? contents.items.find((item) => String(item.key) === field)
      : undefined;
  }

  #refuse(
    field: string | null,
    message: string,
    reason: TaskCardError['reason'] = field === null ? 'header-invalid' : 'field-invalid',
  ): void {
    const pair = this.#pair(field);
    const at = isNode(pair?.key) ? pair.key.range?.[0] : undefined;
    this.errors.push({
      reason,
      field,
      line: (at === undefined ? 0 : (this.#header?.lines.linePos(at).line ?? 0)) + 1,
      message,
    });
  }

  text(field: string): string | null {
    const value = this.values[field];
    if (value === undefined || value === null) return null;
    if (typeof value === 'object') {
      this.#refuse(field, `${field} must be one value`);
      return null;
    }
    const written = String(value).trim();
    return written === '' || written === '—' || written === '-' ? null : written;
  }

  /**
   * A sentence. `title: Repair the tables (feedback #8309)` is cut by YAML at ` #`, where a comment
   * begins; the value is what YAML says, and the cut is named, because nobody meant a comment there.
   */
  prose(field: string): string | null {
    const value = this.text(field);
    if (value === null || this.#plain) return value;
    const node = this.#pair(field)?.value;
    if (!isScalar(node) || node.type !== 'PLAIN' || !node.range) return value;
    const rest = this.#header?.text.slice(node.range[1]).split('\n', 1)[0] ?? '';
    if (/^[ \t]+#/.test(rest))
      this.#refuse(
        field,
        `${field} is cut at « #», where YAML begins a comment; put the value in quotes to keep «${rest.trim()}»`,
        'text-cut',
      );
    return value;
  }

  number(field: string): number | null {
    const written = this.text(field);
    if (written === null) return null;
    const value = Number(written);
    if (Number.isFinite(value)) return value;
    this.#refuse(field, `${field} must be a number, not ${written}`);
    return null;
  }

  /** One value or a list of them; `split` reads one written value as its tokens. */
  list(field: string, split: (value: string) => string[]): string[] {
    const value = this.values[field];
    if (value === undefined || value === null) return [];
    const entries: unknown[] = Array.isArray(value) ? value : [value];
    return entries.flatMap((entry) => {
      if (typeof entry === 'string' || typeof entry === 'number')
        return split(String(entry));
      if (entry !== null) this.#refuse(field, `${field} must hold plain values`);
      return [];
    });
  }

  word<Word extends string>(
    field: string,
    vocabulary: z.ZodType<Word>,
    replacements: Readonly<Record<string, Word>>,
  ): { value: Word | null; error: string | null } {
    const written = this.text(field);
    if (written === null) return { value: null, error: null };
    const known = vocabulary.safeParse(written);
    if (known.success) return { value: known.data, error: null };
    const replacement = Object.hasOwn(replacements, written)
      ? replacements[written]
      : undefined;
    return replacement === undefined
      ? { value: null, error: `${written} is not a ${field} this package knows` }
      : { value: replacement, error: `${written} is written ${replacement}` };
  }

  shaped<Shape>(field: string, schema: z.ZodType<Shape>): Shape | null {
    const value = this.values[field];
    if (value === undefined || value === null) return null;
    const read = schema.safeParse(value);
    if (read.success) return read.data;
    this.#refuse(field, z.prettifyError(read.error));
    return null;
  }

  participants(): TaskCardParticipant[] {
    const value = this.values.participants;
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      this.#refuse('participants', 'participants must be a list');
      return [];
    }
    const entries: unknown[] = value;
    return entries.flatMap((entry, index) => {
      const read = ParticipantRowSchema.safeParse(entry);
      if (read.success) return [participantOf(read.data)];
      this.#refuse(
        'participants',
        `participants[${index}]: ${z.prettifyError(read.error)}`,
      );
      return [];
    });
  }
}

/** Old rows miss a role or a time; the check judges them, a reader shows what they say. */
const ParticipantRowSchema = TaskCardParticipantSchema.extend({
  role: z.string().default(''),
  at: z.string().default(''),
});

function participantOf(row: TaskCardParticipant): TaskCardParticipant {
  if (row.who === undefined || row.harness !== undefined || row.name !== undefined)
    return row;
  return { ...row, ...splitExecutorProse(row.who) };
}

function firstHeading({ lines }: BodyLines): string | null {
  const prose = proseMask(lines);
  for (const [index, line] of lines.entries()) {
    const heading = prose[index] ? FIRST_HEADING.exec(line)?.[1]?.trim() : undefined;
    if (heading) return heading;
  }
  return null;
}

function progressOf(items: readonly TaskBodyItem[]): TaskProgress {
  const progress = {
    plan: { done: 0, total: 0 },
    acceptance: { done: 0, total: 0 },
    other: { done: 0, total: 0 },
    moved: 0,
    rejected: 0,
    rollout: 0,
  };
  for (const item of items) {
    if (item.state === 'moved' || item.state === 'rejected') {
      progress[item.state] += 1;
      continue;
    }
    const list =
      item.section === 'plan' || item.section === 'acceptance' ? item.section : 'other';
    progress[list].total += 1;
    if (item.state !== 'done') continue;
    progress[list].done += 1;
    if (item.fields.some((field) => field.key === 'rollout')) progress.rollout += 1;
  }
  return progress;
}

/** The checks without the items somebody closed since: what is closed waits for no run. */
function stillAwaited(
  checks: readonly TaskCheck[],
  items: readonly TaskBodyItem[] | null,
): TaskCheck[] {
  const isClosed = (words: string) => {
    const [only, ...others] = (items ?? []).filter(({ text }) => text.includes(words));
    return only !== undefined && others.length === 0 && only.state !== 'open';
  };
  return checks.flatMap((check) => {
    const left = check.items.filter((words) => !isClosed(words));
    return left.length === 0 ? [] : [{ ...check, items: left }];
  });
}

/**
 * The card of one task, from its text and the path it was read from: no file is opened, so the
 * same function answers in a browser, in a hub that receives the text and in a daemon that reads it.
 * It never refuses a text. What cannot be read is on the card (`errors`, `categoryError`,
 * `relationIssues`, `waitingOnErrors`, `releaseRequirementIssues`).
 */
export function readTaskCard(input: TaskCardInput): TaskCard {
  const { text, vocabulary } = input;
  const place = placeOf(input.file);
  const split = splitFrontmatter(text);
  const body = () => bodyLines(text, split);
  const written = split.status === 'present' ? taskHeaderOf(split.header) : null;
  const plain = written === null ? null : readPlainHeader(written.text);
  const header = written === null || plain !== null ? written : mendTaskHeader(written);
  const fields = new HeaderFields(
    split.status === 'unclosed' ? 'header-unclosed' : 'header-absent',
    written,
    header,
    plain,
  );
  const has = (field: string) => Object.hasOwn(fields.values, field);
  const items = vocabulary === null ? null : taskBodyOf(body(), vocabulary).items;
  const relations =
    header === null
      ? { entries: [], issues: [] }
      : plain !== null && plain.values.related !== null
        ? plainTaskRelations(plain)
        : taskRelationsOf(header);
  const waiting = header !== null && has('waiting-on') ? taskWaitingOnOf(header) : null;
  const release =
    header !== null && has('release-requirements') ? releaseRequirementsOf(header) : null;
  const category = fields.word(
    'category',
    TaskCategorySchema,
    TASK_CATEGORY_REPLACEMENTS,
  );
  const priority = fields.word(
    'priority',
    TaskPrioritySchema,
    TASK_PRIORITY_REPLACEMENTS,
  );
  // Detach extracted substrings from the full markdown buffer so long-lived caches
  // (such as `createTaskCardReader`) do not retain entire `.md` files via JSC sliced strings.
  return structuredClone({
    ...place,
    file: input.file,
    title:
      fields.prose('title') ?? firstHeading(body()) ?? place.name.replace(/\.md$/, ''),
    id: fields.text('id'),
    description: fields.prose('description'),
    type: fields.text('type'),
    status: fields.text('status'),
    category: category.value,
    categoryError: category.error,
    priority: priority.value,
    priorityError: priority.error,
    pipeline: fields.text('pipeline'),
    order: fields.number('order'),
    created: fields.text('created'),
    updated: fields.text('updated'),
    completed: fields.text('completed'),
    requestedBy: fields.text('requested-by'),
    origin: fields.text('origin'),
    owner: fields.text('owner'),
    because: fields.prose('because'),
    effort: fields.text('effort'),
    impact: fields.prose('impact'),
    defrost: fields.prose('defrost'),
    implementationRepository: fields.text('implementation-repository'),
    voices: fields.list('voices', splitReferenceValue),
    tags: fields.list('tags', splitReferenceValue),
    dependsOn: fields.list('depends-on', splitReferenceValue),
    blockedBy: fields.list('blocked-by', splitReferenceValue),
    relations: relations.entries,
    relationIssues: relations.issues,
    waitingOn: waiting?.accepted.map((entry) => entry.value) ?? [],
    waitingOnErrors:
      waiting === null
        ? []
        : [...waiting.errors, ...waiting.rejected.flatMap((entry) => entry.issues)],
    checkedBy: stillAwaited(fields.shaped('checked-by', TaskChecksSchema) ?? [], items),
    releaseRequirements: release?.status === 'valid' ? release.requirements : [],
    releaseRequirementIssues: release?.status === 'invalid' ? release.issues : [],
    footprint: fields.shaped('footprint', TaskFootprintSchema),
    participants: fields.participants(),
    progress: items === null ? null : progressOf(items),
    header: fields.values,
    errors: fields.errors,
  });
}
