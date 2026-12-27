import path from 'node:path';
import { parseSync } from 'oxc-parser';
import { gitQuery } from './git-query.ts';
import { stripJsonc } from './jsonc.ts';
import { PASSPORT_FILE } from './passport-schema.ts';
import {
  identifierName,
  lineOf,
  memberName,
  type SemanticNode,
  semanticChildren,
  semanticNode,
  snippetAt,
} from './semantic-ast.ts';
import {
  type DiffEntry,
  type DiffSide,
  listDiffEntries,
  MAX_DIFF_FILE_BYTES,
  readHeadSides,
  readWorkingSide,
  repositoryPrefix,
} from './semantic-diff-sources.ts';
import {
  collectTestWeakening,
  type LocatedHit,
  TEST_FILE,
} from './semantic-test-weakening.ts';

interface DiffWeakeningFinding {
  rule:
    | 'test-weakening-in-diff'
    | 'filter-weakening-in-diff'
    | 'diff-weakening-not-inspected';
  severity: 'warning';
  file: string;
  line: number;
  snippet: string;
  detail: string;
}

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const PRIVACY_AUDIT_PATH =
  /(?:privacy|public-surface|content-audit|redact|secret-scan|leak)/i;
const STRICT_ALLOWLIST_BINDING =
  /(?:exemption|exempt|allowlist|allow_list|waiver|ignore_?list|skip_?list)/i;
const PRIVACY_ALLOWLIST_BINDING =
  /(?:exemption|exempt|allowlist|allow_list|allowed|waiver|ignore_?list|skip_?list)/i;

function parseProgramOrNull(file: string, source: string): SemanticNode | null {
  try {
    const parsed = parseSync(file, source);
    if (parsed.errors.length > 0 || !semanticNode(parsed.program)) return null;
    return parsed.program;
  } catch {
    // tolerates: malformed or non-JS/TS diff files are skipped by the diff heuristic without aborting unrelated checks
    return null;
  }
}

function collectionSize(expr: unknown): number | null {
  if (!semanticNode(expr)) return null;
  if (
    expr.type === 'TSAsExpression' ||
    expr.type === 'TSSatisfiesExpression' ||
    expr.type === 'ParenthesizedExpression'
  ) {
    return collectionSize(expr.expression);
  }
  if (expr.type === 'CallExpression' && semanticNode(expr.callee)) {
    const callee = expr.callee;
    const method = memberName(callee);
    if (
      callee.type === 'MemberExpression' &&
      identifierName(callee.object) === 'Object' &&
      (method === 'freeze' || method === 'seal') &&
      Array.isArray(expr.arguments) &&
      expr.arguments[0] !== undefined
    ) {
      return collectionSize(expr.arguments[0]);
    }
  }
  if (expr.type === 'ArrayExpression' && Array.isArray(expr.elements)) {
    return expr.elements.length;
  }
  if (expr.type === 'ObjectExpression' && Array.isArray(expr.properties)) {
    return expr.properties.length;
  }
  if (
    expr.type === 'NewExpression' &&
    semanticNode(expr.callee) &&
    (identifierName(expr.callee) === 'Set' || identifierName(expr.callee) === 'Map') &&
    Array.isArray(expr.arguments)
  ) {
    const first = expr.arguments[0];
    if (first === undefined) return 0;
    return collectionSize(first);
  }
  return null;
}

function collectAllowlistBindings(
  program: SemanticNode,
  source: string,
  pattern: RegExp,
): Map<string, { total: number; line: number; snippet: string }> {
  const bindings = new Map<string, { total: number; line: number; snippet: string }>();
  function visit(node: SemanticNode): void {
    if (node.type === 'VariableDeclarator') {
      const name = identifierName(node.id);
      if (name !== undefined && pattern.test(name)) {
        const size = collectionSize(node.init);
        if (size !== null) {
          const start = node.start ?? 0;
          const end = node.end ?? start;
          const existing = bindings.get(name);
          bindings.set(name, {
            total: (existing?.total ?? 0) + size,
            line: existing?.line ?? lineOf(source, start),
            snippet: existing?.snippet ?? snippetAt(source, start, end),
          });
        }
      }
    }
    for (const child of semanticChildren(node)) visit(child);
  }
  visit(program);
  return bindings;
}

function countRegexPatterns(program: SemanticNode): number {
  let count = 0;
  function visit(node: SemanticNode): void {
    if (node.type === 'Literal' && 'regex' in node && node.regex !== undefined) {
      count++;
    } else if (
      (node.type === 'NewExpression' || node.type === 'CallExpression') &&
      identifierName(node.callee) === 'RegExp'
    ) {
      count++;
    }
    for (const child of semanticChildren(node)) visit(child);
  }
  visit(program);
  return count;
}

interface PassportExceptions {
  readonly deferred: readonly string[];
  readonly outside: readonly string[];
}

/** What a passport leaves unchecked: the rules it defers and the folders no scan reads. */
function exceptionsFromPassport(text: string): PassportExceptions | null {
  try {
    const parsed: unknown = JSON.parse(stripJsonc(text));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const read = (holder: unknown, key: string): unknown =>
      typeof holder === 'object' && holder !== null
        ? Reflect.get(holder, key)
        : undefined;
    const rules = read(parsed, 'rules');
    const deferred = read(rules, 'deferred');
    const outside = read(read(rules, 'scan'), 'outside');
    return {
      deferred:
        typeof deferred === 'object' && deferred !== null && !Array.isArray(deferred)
          ? Object.keys(deferred).sort()
          : [],
      outside: Array.isArray(outside)
        ? outside
            .map((entry) => read(entry, 'path'))
            .filter((entry) => typeof entry === 'string')
            .sort()
        : [],
    };
  } catch {
    // tolerates: invalid JSON in an in-progress passport is reported by the passport parser itself
    return null;
  }
}

interface Finder {
  root: string;
  findings: DiffWeakeningFinding[];
}

function warn(
  finder: Finder,
  rule: DiffWeakeningFinding['rule'],
  relative: string,
  hit: { line: number; snippet: string; detail: string },
): void {
  finder.findings.push({
    rule,
    severity: 'warning',
    file: path.resolve(finder.root, relative),
    ...hit,
  });
}

/**
 * The text of one side, or `null` with the reason the side was not inspected recorded as a
 * `diff-weakening-not-inspected` warning naming the file: a vendored bundle over the budget of one
 * file is a boundary of the detector, said once, and never a reason for the check to stop.
 */
function textOrBoundary(
  finder: Finder,
  relative: string,
  sideName: 'HEAD' | 'working tree',
  side: DiffSide | undefined,
): string | null {
  if (side === undefined || side.kind === 'absent') return null;
  if (side.kind === 'text') return side.text;
  const reason =
    side.kind === 'over-budget'
      ? `its ${sideName} side is ${side.bytes} bytes, over the ${MAX_DIFF_FILE_BYTES} bytes one file may hold`
      : `its ${sideName} side could not be read: ${side.reason}`;
  warn(finder, 'diff-weakening-not-inspected', relative, {
    line: 1,
    snippet:
      side.kind === 'over-budget'
        ? `${relative} (${side.bytes} bytes)`
        : `${relative} (${sideName})`,
    detail: `Diff weakening was not inspected in ${relative}: ${reason}.`,
  });
  return null;
}

/**
 * A test file deleted beside an untracked file with the same bytes is a move Git could not pair
 * because the new path is not staged; it is judged as the rename it is.
 */
function pairUnstagedMoves(
  entries: readonly DiffEntry[],
  head: ReadonlyMap<string, DiffSide>,
  working: ReadonlyMap<string, DiffSide>,
): DiffEntry[] {
  const unpaired = new Set(
    entries.flatMap((entry) =>
      entry.kind === 'added' && entry.afterPath !== null ? [entry.afterPath] : [],
    ),
  );
  const moved = new Set<string>();
  const result = entries.map((entry): DiffEntry => {
    if (entry.kind !== 'deleted' || entry.beforePath === null) return entry;
    const before = head.get(entry.beforePath);
    if (before?.kind !== 'text') return entry;
    for (const candidate of unpaired) {
      const after = working.get(candidate);
      if (after?.kind === 'text' && after.text === before.text) {
        unpaired.delete(candidate);
        moved.add(candidate);
        return { kind: 'renamed', beforePath: entry.beforePath, afterPath: candidate };
      }
    }
    return entry;
  });
  return result.filter(
    (entry) =>
      !(entry.kind === 'added' && entry.afterPath !== null && moved.has(entry.afterPath)),
  );
}

/** A test file that stops being one: deleted, or renamed to a path no test runner picks up. */
function inspectRemovedTestFile(finder: Finder, entry: DiffEntry): boolean {
  const before = entry.beforePath;
  if (before === null || !TEST_FILE.test(before)) return false;
  if (entry.kind === 'deleted') {
    warn(finder, 'test-weakening-in-diff', before, {
      line: 1,
      snippet: `deleted ${before}`,
      detail: `Diff deletes test file ${before}; its tests no longer run (a move Git did not pair is paired once the new path is staged).`,
    });
    return true;
  }
  if (entry.afterPath !== null && !TEST_FILE.test(entry.afterPath)) {
    warn(finder, 'test-weakening-in-diff', entry.afterPath, {
      line: 1,
      snippet: `${before} -> ${entry.afterPath}`,
      detail: `Diff renames test file ${before} to ${entry.afterPath}, which no test file pattern matches, so its tests no longer run.`,
    });
  }
  return false;
}

function inspectPassport(finder: Finder, before: string, after: string): void {
  const held = exceptionsFromPassport(before);
  const holds = exceptionsFromPassport(after);
  if (held === null || holds === null) return;
  const report = (field: string, noun: string, added: readonly string[]) => {
    if (added.length === 0) return;
    warn(finder, 'filter-weakening-in-diff', PASSPORT_FILE, {
      line: 1,
      snippet: `${field} +[${added.join(', ')}]`,
      detail: `Diff adds ${added.length} new ${noun} in ${PASSPORT_FILE}: ${added.join(', ')}.`,
    });
  };
  report(
    'rules.deferred',
    'deferred rule(s)',
    holds.deferred.filter((rule) => !held.deferred.includes(rule)),
  );
  report(
    'rules.scan.outside',
    'folder(s) left out of the checks',
    holds.outside.filter((folder) => !held.outside.includes(folder)),
  );
}

function inspectTestWeakening(
  finder: Finder,
  relative: string,
  before: { program: SemanticNode; text: string } | null,
  after: { program: SemanticNode; text: string },
): void {
  const beforeHits =
    before === null ? [] : collectTestWeakening(before.program, before.text);
  /*
   * A file that did not exist weakened nothing: a test it skips where the run lacks the thing it
   * needs was never run before. Its unconditional `skip`, `only` and `todo` are still named. A
   * consumer heard four such lines from two new specs that skip off chromium on every gate.
   */
  const afterHits = collectTestWeakening(after.program, after.text).filter(
    (hit) => before !== null || hit.conditional !== true,
  );
  const netAdded = afterHits.length - beforeHits.length;
  if (netAdded <= 0) return;
  const beforeCounts = new Map<string, number>();
  for (const hit of beforeHits)
    beforeCounts.set(hit.snippet, (beforeCounts.get(hit.snippet) ?? 0) + 1);
  const added: LocatedHit[] = [];
  for (const hit of afterHits) {
    const remaining = beforeCounts.get(hit.snippet) ?? 0;
    if (remaining > 0) beforeCounts.set(hit.snippet, remaining - 1);
    else added.push(hit);
  }
  const toReport = (added.length > 0 ? added : afterHits.slice(beforeHits.length)).slice(
    0,
    netAdded,
  );
  for (const hit of toReport)
    warn(finder, 'test-weakening-in-diff', relative, {
      line: hit.line,
      snippet: hit.snippet,
      detail: `Diff adds test-weakening ${hit.label} (count ${beforeHits.length} -> ${afterHits.length}).`,
    });
}

function inspectFilters(
  finder: Finder,
  relative: string,
  before: { program: SemanticNode; text: string },
  after: { program: SemanticNode; text: string },
): void {
  const isPrivacyAuditFile = PRIVACY_AUDIT_PATH.test(relative);
  const pattern = isPrivacyAuditFile
    ? PRIVACY_ALLOWLIST_BINDING
    : STRICT_ALLOWLIST_BINDING;
  const beforeAllowlists = collectAllowlistBindings(before.program, before.text, pattern);
  for (const [name, afterInfo] of collectAllowlistBindings(
    after.program,
    after.text,
    pattern,
  )) {
    const beforeInfo = beforeAllowlists.get(name);
    if (beforeInfo !== undefined && afterInfo.total > beforeInfo.total) {
      warn(finder, 'filter-weakening-in-diff', relative, {
        line: afterInfo.line,
        snippet: afterInfo.snippet,
        detail: `Diff expands allowlist/exemption ${name} (${beforeInfo.total} -> ${afterInfo.total} entries).`,
      });
    } else if (beforeInfo === undefined && isPrivacyAuditFile && afterInfo.total > 0) {
      warn(finder, 'filter-weakening-in-diff', relative, {
        line: afterInfo.line,
        snippet: afterInfo.snippet,
        detail: `Diff introduces allowlist/exemption ${name} (${afterInfo.total} entries) in a privacy/content-audit rule.`,
      });
    }
  }
  if (!isPrivacyAuditFile || TEST_FILE.test(relative)) return;
  const beforeRegexes = countRegexPatterns(before.program);
  const afterRegexes = countRegexPatterns(after.program);
  if (afterRegexes < beforeRegexes)
    warn(finder, 'filter-weakening-in-diff', relative, {
      line: 1,
      snippet: `${relative} (patterns ${beforeRegexes} -> ${afterRegexes})`,
      detail: `Diff reduces regex pattern count in privacy/content-audit module (${beforeRegexes} -> ${afterRegexes}).`,
    });
}

function inspectSource(
  finder: Finder,
  entry: DiffEntry,
  head: ReadonlyMap<string, DiffSide>,
  working: ReadonlyMap<string, DiffSide>,
): void {
  const relative = entry.afterPath;
  if (relative === null) return;
  const afterText = textOrBoundary(
    finder,
    relative,
    'working tree',
    working.get(relative),
  );
  const beforeText =
    entry.beforePath === null
      ? null
      : textOrBoundary(finder, relative, 'HEAD', head.get(entry.beforePath));
  if (relative === PASSPORT_FILE) {
    if (afterText !== null && beforeText !== null)
      inspectPassport(finder, beforeText, afterText);
    return;
  }
  if (afterText === null) return;
  const afterProgram = parseProgramOrNull(relative, afterText);
  if (afterProgram === null) return;
  const after = { program: afterProgram, text: afterText };
  const beforeProgram =
    beforeText === null ? null : parseProgramOrNull(relative, beforeText);
  const before =
    beforeProgram === null || beforeText === null
      ? null
      : { program: beforeProgram, text: beforeText };
  if (TEST_FILE.test(relative)) inspectTestWeakening(finder, relative, before, after);
  if (before !== null) inspectFilters(finder, relative, before, after);
}

function inspected(file: string | null): file is string {
  return file !== null && (file === PASSPORT_FILE || SOURCE_FILE.test(file));
}

/**
 * Inspects working-tree changes against `HEAD` for test weakening and privacy/content-audit filter
 * weakening, as review-only warnings.
 *
 * Test weakening is a net growth of calls through `.skip`/`.todo`/`.only`/`.failing`/`.skipIf`/`.if`/
 * `.runIf`/`.todoIf` and the `x*`/`f*` aliases, a reference to such a modifier chosen at run time
 * (`CI ? test.skip : test`), a deleted test file, and a test file renamed to a path no test runner
 * picks up. Filter weakening is new `rules.deferred` and `rules.scan.outside` entries, growing exemption/allowlist tables
 * (test guards included), or removed regex patterns in non-test privacy/content-audit modules.
 *
 * Both sides of every file are read in batched Git calls, each refused by size before it is read:
 * a file over the budget is named by a `diff-weakening-not-inspected` warning. Returns `[]` outside
 * a Git working tree or when `HEAD` does not exist yet; a Git query that fails or overruns is raised.
 */
export async function findDiffWeakeningFindings(input: {
  root: string;
}): Promise<DiffWeakeningFinding[]> {
  const root = path.resolve(input.root);
  if ((await gitQuery(root, ['rev-parse', '--verify', 'HEAD'], 4096)) === null) return [];
  const prefix = await repositoryPrefix(root);
  const listed = await listDiffEntries(root);
  const headPaths = listed.flatMap((entry) =>
    entry.beforePath !== null &&
    (inspected(entry.afterPath) ||
      (entry.kind === 'deleted' && TEST_FILE.test(entry.beforePath)))
      ? [entry.beforePath]
      : [],
  );
  const head = await readHeadSides(root, prefix, [...new Set(headPaths)]);
  const working = new Map<string, DiffSide>();
  for (const entry of listed)
    if (inspected(entry.afterPath))
      working.set(entry.afterPath, await readWorkingSide(root, entry.afterPath));
  const finder: Finder = { root, findings: [] };
  for (const entry of pairUnstagedMoves(listed, head, working)) {
    if (inspectRemovedTestFile(finder, entry)) continue;
    if (inspected(entry.afterPath)) inspectSource(finder, entry, head, working);
  }
  return finder.findings;
}
