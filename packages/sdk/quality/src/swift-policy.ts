import path from 'node:path';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { readTextIfNotBinary } from './repository-text.ts';
import { lineOf, snippetAt } from './semantic-ast.ts';
import type { SemanticFinding } from './semantic-policy.ts';
import type { SemanticRuleId } from './semantic-rule-registry.ts';
import { popoversPlacedByHand } from './swift-popover-place.ts';
import { readSwiftSource, type SwiftSource } from './swift-source.ts';

interface SwiftRule {
  readonly rule: SemanticRuleId;
  /** `// <marker>: <reason>` beside the code or above it lets the code be. */
  readonly marker: string;
  /** A file without this word has nothing for the rule, and is not read further. */
  readonly word: string;
  readonly detail: string;
  /** Where the refused code starts and ends. */
  readonly find: (source: SwiftSource) => readonly (readonly [number, number])[];
}

/** Every rule about Swift: the next one is an entry here and in the registry of rules. */
const SWIFT_RULES: readonly SwiftRule[] = [
  {
    rule: 'swift-popover-by-hand',
    marker: 'popover-place',
    word: 'relativeTo',
    detail:
      'AppKit places the popover before SwiftUI knows its size, so it grows out of the screen. Show it with StitchPopover { … }.show(at: rect, of: view, edge: .bottom) of stitchkit-macos or .popover(isPresented:) of SwiftUI, or say why not: // popover-place: <reason>.',
    find: popoversPlacedByHand,
  },
];

/** The lines a comment may stand on to explain the code: its own, those it goes on from, the comments above. */
function explainingLines(source: SwiftSource, start: number, end: number): Set<number> {
  const text = source.text.split('\n');
  const code = source.code.split('\n');
  const last = lineOf(source.text, end);
  let first = lineOf(source.text, start);
  while (first > 1 && /^\s*[?!]?\./.test(code[first - 1] ?? '')) first -= 1;
  const isComment = (line: number) =>
    (code[line - 1] ?? '').trim() === '' && (text[line - 1] ?? '').trim() !== '';
  while (first > 1 && isComment(first - 1)) first -= 1;
  return new Set(Array.from({ length: last - first + 1 }, (_, index) => first + index));
}

function findInSource(source: SwiftSource, rule: SwiftRule) {
  const reason = new RegExp(`^[\\s*/]*${rule.marker}\\s*:\\s*[^\\s*/]`);
  const reasons = source.comments.filter(({ text }) => reason.test(text));
  const used = new Set<number>();
  const hit = (start: number, end: number, detail: string) => ({
    line: lineOf(source.text, start),
    snippet: snippetAt(source.text, start, end),
    detail,
  });
  const refused = rule.find(source).flatMap(([start, end]) => {
    const lines = explainingLines(source, start, end);
    const own = reasons.filter((comment) =>
      lines.has(lineOf(source.text, comment.end - 1)),
    );
    for (const comment of own) used.add(comment.start);
    return own.length > 0 ? [] : [hit(start, end, rule.detail)];
  });
  const idle = reasons
    .filter(({ start }) => !used.has(start))
    .map(({ start, end }) =>
      hit(start, end, `This // ${rule.marker}: reason explains nothing here: remove it.`),
    );
  return [...refused, ...idle];
}

/** What the rules about Swift refuse in the files of a repository. */
export async function findSwiftFindings(
  root: string,
  files: readonly string[],
): Promise<SemanticFinding[]> {
  const findings: SemanticFinding[] = [];
  for (const file of files) {
    if (!file.endsWith('.swift')) continue;
    const absolute = path.join(root, file);
    /* A link leads to a file that is listed itself, and a deleted one holds nothing. */
    if (!(await lstatOrNull(absolute))?.isFile()) continue;
    const text = await readTextIfNotBinary(absolute);
    if (text === null) continue;
    const rules = SWIFT_RULES.filter(
      ({ word, marker }) => text.includes(word) || text.includes(marker),
    );
    if (rules.length === 0) continue;
    const source = readSwiftSource(text);
    for (const rule of rules)
      for (const hit of findInSource(source, rule))
        findings.push({ rule: rule.rule, severity: 'error', file: absolute, ...hit });
  }
  return findings;
}
