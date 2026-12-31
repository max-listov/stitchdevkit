import { splitFrontmatter } from '../../src/frontmatter.ts';
import { headerFindings, unquotedHeaderLine } from './backlog-contract-header.ts';
import { placeField } from './document-stamp-journal.ts';
import {
  type DocumentVocabulary,
  LABEL_COLON,
  labelPattern,
  labelWithColon,
} from './document-vocabulary.ts';
import { headerFieldEnd } from './header-field-lines.ts';
import { parseTaskBody, type TaskBodyItem } from './task-body.ts';
import type { TaskCheck } from './task-check.ts';
import type { TaskWaitingOn } from './task-waiting-on.ts';

/*
 * Edits of the text of a task, each touching the lines it is about and no other. Nothing here reads a
 * clock or a disk.
 */

/** One line of a header, quoted only where YAML would read the bare words as something else. */
function scalarLine(prefix: string, value: string): string {
  const quoted = `${prefix}${JSON.stringify(value)}`;
  return unquotedHeaderLine(quoted) ?? quoted;
}

/** The lines of a field, its indented continuation included, replaced by `lines`; none removes it. */
function withFieldLines(
  source: string,
  field: string,
  lines: readonly string[],
  order: readonly string[],
): string {
  const split = splitFrontmatter(source);
  if (split.status !== 'present' || split.crlf)
    throw new Error('document-has-no-frontmatter');
  const header = split.lines.slice(1, split.end);
  const rest = split.lines.slice(split.end);
  let at = header.findIndex((line) => line.startsWith(`${field}:`));
  let length = 0;
  if (at !== -1) {
    length = headerFieldEnd(header, at) - at;
  } else {
    if (lines.length === 0) return source;
    at = placeField({ header, field, order });
  }
  header.splice(at, length, ...lines);
  return [split.lines[0], ...header, ...rest].join('\n');
}

export function withHeaderField(
  source: string,
  field: string,
  value: string | readonly string[] | null,
  order: readonly string[],
): string {
  const lines =
    value === null
      ? []
      : typeof value === 'string'
        ? [scalarLine(`${field}: `, value)]
        : value.length === 0
          ? []
          : [`${field}:`, ...value.map((entry) => scalarLine('  - ', entry))];
  return withFieldLines(source, field, lines, order);
}

export function withWaits(
  source: string,
  waits: readonly TaskWaitingOn[],
  order: readonly string[],
): string {
  const lines = waits.flatMap((wait) =>
    Object.entries(wait).map(([key, value], index) =>
      scalarLine(`${index === 0 ? '  - ' : '    '}${key}: `, String(value)),
    ),
  );
  return withFieldLines(
    source,
    'waiting-on',
    lines.length === 0 ? [] : ['waiting-on:', ...lines],
    order,
  );
}

export function withChecks(
  source: string,
  checks: readonly TaskCheck[],
  order: readonly string[],
): string {
  const lines = checks.flatMap((check) =>
    Object.entries(check).flatMap(([key, value], index) => {
      const prefix = `${index === 0 ? '  - ' : '    '}${key}:`;
      if (value === undefined) return [];
      return typeof value === 'string'
        ? [scalarLine(`${prefix} `, value)]
        : [prefix, ...value.map((entry) => scalarLine('      - ', entry))];
    }),
  );
  return withFieldLines(
    source,
    'checked-by',
    lines.length === 0 ? [] : ['checked-by:', ...lines],
    order,
  );
}

/** The header in the order its repository declares; as it is, when moving its lines would change what they say. */
export function withHeaderOrder(source: string, order: readonly string[]): string {
  const split = splitFrontmatter(source);
  if (split.status !== 'present' || split.crlf) return source;
  const { repaired } = headerFindings({
    file: '',
    frontmatter: split.lines.slice(1, split.end).join('\n'),
    declared: order,
    referenceFields: [],
  });
  return repaired === null
    ? source
    : [split.lines[0], ...repaired, ...split.lines.slice(split.end)].join('\n');
}

/** An item under the name a command calls it by: `p1` in the plan, `a2` in the acceptance, `o3` elsewhere. */
export interface NamedTaskItem extends TaskBodyItem {
  readonly id: string;
}

/** The items of a task, numbered in each list in document order; of those elsewhere, the ones with a box. */
export function namedTaskItems(
  source: string,
  vocabulary: DocumentVocabulary,
): NamedTaskItem[] {
  let plan = 0;
  let acceptance = 0;
  let other = 0;
  return parseTaskBody(source, vocabulary).items.flatMap((item) => {
    if (item.section === 'plan') return [{ ...item, id: `p${++plan}` }];
    if (item.section === 'acceptance') return [{ ...item, id: `a${++acceptance}` }];
    return item.state === 'open' || item.state === 'done'
      ? [{ ...item, id: `o${++other}` }]
      : [];
  });
}

/** One item closed, and what proves it. */
export interface TaskTick {
  /** `p1` or `a1`, or words found in one item only. */
  readonly item: string;
  readonly evidence: string;
}

/** The item `asked` names: by `p1` or `a1`, or by words only it has. */
export function taskItemOf(
  items: readonly NamedTaskItem[],
  asked: string,
): NamedTaskItem {
  const byId = items.find(({ id }) => id === asked);
  if (byId !== undefined) return byId;
  const found = items.filter(({ text }) => text.includes(asked));
  const [only] = found;
  if (only !== undefined && found.length === 1) return only;
  throw new Error(
    `${found.length === 0 ? 'task-item-not-found' : 'task-item-ambiguous'}: ${asked}\n${(found.length === 0 ? items : found).map(({ id, text }) => `  ${id} ${text}`).join('\n')}`,
  );
}

/** The text with these items without their boxes, as work that goes on in another task. */
export function withMovedItems(
  source: string,
  moved: { readonly items: readonly string[]; readonly to: string },
  vocabulary: DocumentVocabulary,
): string {
  const items = namedTaskItems(source, vocabulary);
  const lines = source.split('\n');
  for (const asked of moved.items) {
    const { line, text } = taskItemOf(items, asked);
    lines[line - 1] = `- ${labelWithColon(vocabulary, 'moved')} ${text} → ${moved.to}`;
  }
  return lines.join('\n');
}

/** The text with each named item ticked and its evidence written under it, under the label its list owes. */
export function withTicks(
  source: string,
  ticks: readonly TaskTick[],
  vocabulary: DocumentVocabulary,
): string {
  const items = namedTaskItems(source, vocabulary);
  const lines = source.split('\n');
  const taken = new Map<number, string[]>();
  /* The label is written here; one given with the evidence would stand twice. */
  const written = new RegExp(
    `^(?:${labelPattern(vocabulary, ['done', 'verified'])})${LABEL_COLON}\\s*`,
    'u',
  );
  for (const { item: asked, evidence } of ticks) {
    const item = taskItemOf(items, asked);
    if (item.state !== 'open' || taken.has(item.line))
      throw new Error(`task-item-not-open: ${item.id} ${item.text}`);
    const [first = '', ...more] = evidence.trim().replace(written, '').split('\n');
    if (first === '') throw new Error(`task-item-evidence-empty: ${item.id}`);
    const label = labelWithColon(
      vocabulary,
      item.section === 'acceptance' ? 'verified' : 'done',
    );
    taken.set(item.line, [
      `  ${label} ${first.trim()}`,
      ...more.map((line) => `  ${line.trim()}`.trimEnd()).filter((line) => line !== ''),
    ]);
  }
  /* From the last item up, so the line numbers of the ones above stay true. */
  for (const [line, evidence] of [...taken].sort(([a], [b]) => b - a)) {
    const at = line - 1;
    lines[at] = (lines[at] ?? '').replace('[ ]', '[x]');
    let end = at + 1;
    while (/^[ \t]+\S/.test(lines[end] ?? '')) end += 1;
    lines.splice(end, 0, ...evidence);
  }
  return lines.join('\n');
}
