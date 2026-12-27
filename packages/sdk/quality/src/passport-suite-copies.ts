import {
  applyEdits,
  createScanner,
  type Edit,
  findNodeAtLocation,
  type Node,
  parse,
  parseTree,
  SyntaxKind,
} from 'jsonc-parser';
import { z } from 'zod';
import { DEFAULT_FIELD_ORDER } from './repository-layout-schema.ts';
import { isReplacedTaskField, repeatsSuiteRequirement } from './task-header-fields.ts';

const KEYS = ['headerFields', 'requiredFields'] as const;

/** Only what finding a copy needs, so a passport with another defect is still read here. */
const WrittenEntriesSchema = z.array(
  z.looseObject({ field: z.string(), shape: z.string().optional() }).catch({ field: '' }),
);

function rulesOf(text: string): Record<string, unknown> {
  const rules = z.looseObject({ rules: z.looseObject({}) }).safeParse(parse(text));
  return rules.success ? rules.data.rules : {};
}

/** Where the comma between two neighbouring items stands; a comment may hold one of its own. */
function commaBetween(text: string, left: Node, right: Node): number {
  const start = left.offset + left.length;
  const scanner = createScanner(text.slice(start, right.offset));
  for (let token = scanner.scan(); token !== SyntaxKind.EOF; token = scanner.scan())
    if (token === SyntaxKind.CommaToken) return start + scanner.getTokenOffset();
  throw new Error('no comma between two items of a list');
}

/**
 * The text without some items of one list or some keys of one object. `modify` of the parser takes
 * the comments beside an item with it and indents anew; here an item goes with one comma and its own
 * line, and everything else stays as it was written.
 */
function withoutItems(
  text: string,
  items: readonly Node[],
  gone: ReadonlySet<number>,
): string {
  const lastKept = items.findLastIndex((_, index) => !gone.has(index));
  const edits: Edit[] = [];
  items.forEach((item, index) => {
    if (!gone.has(index)) return;
    const lead = /(?:\r?\n)?[ \t]*$/.exec(text.slice(0, item.offset))?.[0].length ?? 0;
    edits.push({ offset: item.offset - lead, length: item.length + lead, content: '' });
    const left = index < lastKept ? item : items[index - 1];
    const right = index < lastKept ? items[index + 1] : item;
    if (left && right)
      edits.push({ offset: commaBetween(text, left, right), length: 1, content: '' });
  });
  return applyEdits(text, edits);
}

/** The text without one key of the object at `parent`. */
function withoutKey(text: string, parent: readonly string[], key: string): string {
  const tree = parseTree(text);
  const members = (tree && findNodeAtLocation(tree, [...parent])?.children) ?? [];
  const at = members.findIndex((member) => member.children?.[0]?.value === key);
  return at === -1 ? text : withoutItems(text, members, new Set([at]));
}

/**
 * A passport without the entries that repeat what DevKit says for every repository, and the names
 * of what went; `null` when it repeats nothing. Only the entries are taken out: the rest of the
 * text, comments included, stays as it was written, and a list left empty goes with its key.
 */
export function withoutSuiteCopies(
  text: string,
): { text: string; removed: string[] } | null {
  let result = text;
  const removed: string[] = [];
  for (const key of KEYS) {
    const entries = WrittenEntriesSchema.safeParse(rulesOf(result)[key]);
    if (!entries.success) continue;
    const copies = entries.data.flatMap((entry, index) => {
      const copy =
        key === 'headerFields'
          ? DEFAULT_FIELD_ORDER.includes(entry.field) || isReplacedTaskField(entry.field)
          : repeatsSuiteRequirement(entry);
      return copy ? [index] : [];
    });
    if (copies.length === 0) continue;
    removed.push(
      ...copies.map((index) => `rules.${key} ${entries.data[index]?.field ?? ''}`),
    );
    const tree = parseTree(result);
    const items = tree && findNodeAtLocation(tree, ['rules', key])?.children;
    result =
      items === undefined || copies.length === items.length
        ? withoutKey(result, ['rules'], key)
        : withoutItems(result, items, new Set(copies));
  }
  if (removed.length === 0) return null;
  if (Object.keys(rulesOf(result)).length === 0) result = withoutKey(result, [], 'rules');
  return { text: result, removed };
}
