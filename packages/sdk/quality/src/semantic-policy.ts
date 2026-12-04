import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseSync } from 'oxc-parser';
import { gitQuery } from './git-query.ts';
import type { StrictSignalsProfile } from './passport-rules-schema.ts';
import { lineOf, semanticNode, snippetAt } from './semantic-ast.ts';
import { findCalendarVersionZoneHits } from './semantic-calendar-version-zone.ts';
import { runtimeNamespaces } from './semantic-namespaces.ts';
import {
  findStrictSignalFindings,
  isStrictSignalSubject,
} from './semantic-strict-signals.ts';
import { TEST_FILE } from './semantic-test-weakening.ts';
import { legacyZodCalls } from './semantic-zod.ts';

const SKIP_DIRECTORIES = new Set(['node_modules', 'dist', 'build', '.next', 'generated']);
const SOURCE_EXTENSION = /\.[cm]?[jt]sx?$/;
const ORIGINAL_SOURCE = /(?<!\.d)\.(?:ts|tsx)$/;
const OPTIONS_BAG = /^(?:opts?|options|params)$/;
const FUNCTION_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'TSDeclareFunction',
]);

interface AstNode {
  type: string;
  start?: number;
  end?: number;
  [key: string]: unknown;
}

/**
 * The one place a semantic rule exists.
 *
 * Rule names, severities, report validation and CLI texts derive from this
 * registry.
 */
export const SEMANTIC_RULES = [
  {
    id: 'domain-empty-default',
    severity: 'warning',
    summary: 'domain empty default candidate(s) (review only)',
    hint: 'Review whether this typed empty default hides required domain data.',
  },
  {
    id: 'silent-catch',
    severity: 'error',
    summary: 'silent catch(es)',
    hint: 'Handle, log or rethrow the error, or explain the expected best-effort outcome.',
  },
  {
    id: 'no-legacy-zod-api',
    severity: 'error',
    summary: 'deprecated Zod call(s)',
    hint: 'Use the current Zod v4 API.',
  },
  {
    id: 'no-runtime-namespace',
    severity: 'error',
    summary: 'runtime namespace(s)',
    hint: 'Use modules; ambient namespaces may contain only type declarations.',
  },
  {
    id: 'test-weakening-in-diff',
    severity: 'warning',
    summary: 'test weakening in diff (review only)',
    hint: 'Review added .skip/.todo/.only/.failing/.skipIf test calls, modifiers chosen at run time, and deleted or renamed-away test files in the working-tree diff.',
  },
  {
    id: 'diff-weakening-not-inspected',
    severity: 'warning',
    summary: 'diff weakening not inspected (review only)',
    hint: 'The diff weakening detector could not read this part of the diff; review it by hand.',
  },
  {
    id: 'filter-weakening-in-diff',
    severity: 'warning',
    summary: 'privacy/audit filter weakening in diff (review only)',
    hint: 'Review expanded allowlists/exemptions, newly deferred rules or removed patterns in privacy/content-audit rules.',
  },
  {
    id: 'strict-object-on-external-reader',
    severity: 'error',
    summary: 'strict Zod object(s) on external data reader',
    hint: 'Use z.object() or z.looseObject() on untrusted external payloads, or document // strict-external: <reason>.',
  },
  {
    id: 'unexplained-collector-fallback',
    severity: 'error',
    summary: 'unexplained empty fallback(s) in collector',
    hint: 'Surface collector failures instead of collapsing them into empty arrays/null without explanation.',
  },
  {
    id: 'non-utc-release-version-zone',
    severity: 'error',
    summary: 'non-UTC calendar release version time zone(s)',
    hint: 'Use UTC (or omit timeZone, which defaults to UTC) for calendar versionStrategy and release-day helpers.',
  },
] satisfies readonly SemanticRule[];

interface SemanticRule {
  id: string;
  severity: 'warning' | 'error';
  summary: string;
  hint: string;
}

type SemanticRuleId = (typeof SEMANTIC_RULES)[number]['id'];

export function semanticRule(id: SemanticRuleId): SemanticRule {
  const rule = SEMANTIC_RULES.find((candidate) => candidate.id === id);
  if (!rule) throw new Error(`Unknown semantic rule: ${id}`);
  return rule;
}

export interface SemanticFinding {
  rule: SemanticRuleId;
  severity: 'warning' | 'error';
  file: string;
  line: number;
  snippet: string;
  detail?: string;
}

function isNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && 'type' in value;
}

function isEmptyBlock(value: unknown): value is AstNode {
  return (
    isNode(value) &&
    value.type === 'BlockStatement' &&
    Array.isArray(value.body) &&
    value.body.length === 0
  );
}

function hasExplanation(source: string, block: AstNode): boolean {
  const start = block.start ?? 0;
  const end = block.end ?? start;
  return source.slice(start + 1, Math.max(start + 1, end - 1)).trim().length > 0;
}

/**
 * Whether the declared type says, where it is written, that the empty object is a whole value
 * of it: `Partial<…>` (also under `Readonly<…>`), an inline type whose every member is
 * optional or an index signature, or an intersection of those. The finding exists for a
 * default that leaves a reader asking whether callers owed data. These types answer the
 * question in the signature. Two consumers heard the same line on every release for
 * `overrides: Partial<SendInput<…>> = {}` and for `{ height = 3, floor = … }: { height?:
 * number; floor?: string } = {}`, and nothing in either was missing. A named type is not
 * read through, because the reader of the signature cannot see it.
 */
function emptyObjectIsWholeValue(type: unknown): boolean {
  if (!isNode(type)) return false;
  if (type.type === 'TSTypeAnnotation')
    return emptyObjectIsWholeValue(type.typeAnnotation);
  if (type.type === 'TSTypeLiteral')
    return (
      Array.isArray(type.members) &&
      type.members.every(
        (member) =>
          isNode(member) &&
          (member.type === 'TSIndexSignature' || member.optional === true),
      )
    );
  if (type.type === 'TSIntersectionType')
    return Array.isArray(type.types) && type.types.every(emptyObjectIsWholeValue);
  if (type.type !== 'TSTypeReference' || !isNode(type.typeName)) return false;
  const name = type.typeName.type === 'Identifier' ? type.typeName.name : null;
  if (name === 'Partial') return true;
  const typeArguments = isNode(type.typeArguments) ? type.typeArguments.params : null;
  return (
    name === 'Readonly' &&
    Array.isArray(typeArguments) &&
    typeArguments.length === 1 &&
    emptyObjectIsWholeValue(typeArguments[0])
  );
}

function inspectParameters(
  parameters: unknown[],
  source: string,
  file: string,
  findings: SemanticFinding[],
): void {
  for (const rawParameter of parameters) {
    const parameter =
      isNode(rawParameter) &&
      rawParameter.type === 'TSParameterProperty' &&
      isNode(rawParameter.parameter)
        ? rawParameter.parameter
        : rawParameter;
    if (!isNode(parameter) || parameter.type !== 'AssignmentPattern') continue;
    if (!isNode(parameter.left) || !isNode(parameter.right)) continue;

    const isTyped = isNode(parameter.left.typeAnnotation);
    const name =
      parameter.left.type === 'Identifier' && typeof parameter.left.name === 'string'
        ? parameter.left.name
        : '';
    const isEmptyObject =
      parameter.right.type === 'ObjectExpression' &&
      Array.isArray(parameter.right.properties) &&
      parameter.right.properties.length === 0;
    const isEmptyArray =
      parameter.right.type === 'ArrayExpression' &&
      Array.isArray(parameter.right.elements) &&
      parameter.right.elements.length === 0;
    if (!isTyped || OPTIONS_BAG.test(name) || (!isEmptyObject && !isEmptyArray)) continue;
    if (isEmptyObject && emptyObjectIsWholeValue(parameter.left.typeAnnotation)) continue;

    const start = parameter.start ?? 0;
    const end = parameter.end ?? start;
    findings.push({
      rule: 'domain-empty-default',
      severity: 'warning',
      file,
      line: lineOf(source, start),
      snippet: snippetAt(source, start, end),
    });
  }
}

/**
 * A test file's empty default is the fixture, not missing domain data:
 * `offer(overrides: Partial<Offer> = {})` means «the base offer, unchanged», and
 * `offer()` says exactly that. Measured in a consumer whose production code was
 * already clean of this shape: all twenty-three remaining warnings were such
 * factories, so a new real finding would have drowned among familiar ones.
 * Renaming the parameter to `options` to quiet the rule would bend a name to a
 * check. Production code is held exactly as before.
 */
function holdsDomainDefaults(file: string): boolean {
  return !TEST_FILE.test(file);
}

function inspectNode(
  node: unknown,
  source: string,
  file: string,
  findings: SemanticFinding[],
): void {
  if (Array.isArray(node)) {
    for (const child of node) inspectNode(child, source, file, findings);
    return;
  }
  if (!isNode(node)) return;

  if (
    FUNCTION_TYPES.has(node.type) &&
    Array.isArray(node.params) &&
    holdsDomainDefaults(file)
  ) {
    inspectParameters(node.params, source, file, findings);
  }

  let block: AstNode | undefined;
  if (node.type === 'CatchClause' && isEmptyBlock(node.body)) {
    block = node.body;
  } else if (node.type === 'CallExpression' && isNode(node.callee)) {
    const property =
      node.callee.type === 'MemberExpression' ? node.callee.property : undefined;
    const callback = Array.isArray(node.arguments) ? node.arguments[0] : undefined;
    if (
      isNode(property) &&
      property.type === 'Identifier' &&
      property.name === 'catch' &&
      isNode(callback) &&
      (callback.type === 'ArrowFunctionExpression' ||
        callback.type === 'FunctionExpression') &&
      isEmptyBlock(callback.body)
    ) {
      block = callback.body;
    }
  }

  if (block && !hasExplanation(source, block)) {
    const start = block.start ?? 0;
    const end = block.end ?? start;
    findings.push({
      rule: 'silent-catch',
      severity: 'error',
      file,
      line: lineOf(source, start),
      snippet: snippetAt(source, start, end),
    });
  }

  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    inspectNode(node[key], source, file, findings);
  }
}

/**
 * The files git would ship, or null when the root is not a git work tree.
 *
 * Tracked plus untracked-but-not-ignored: exactly the tree a commit and its
 * release candidate can contain. Enumerating the disk instead once made the
 * digest diverge between a developer machine and the candidate — a local
 * ignored build directory (`.next-dev`) carried `.ts` files into the local
 * digest that no checkout of the commit could ever contain, and the release
 * failed with "policy changed" while everything local was green.
 */
/** A listing is one path per file; 64 MiB covers a monorepo of hundreds of thousands of files with room to spare. */
const GIT_LISTING_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

async function gitVisibleFiles(root: string): Promise<string[] | null> {
  if (
    (await gitQuery(
      root,
      ['rev-parse', '--is-inside-work-tree'],
      GIT_LISTING_MAX_OUTPUT_BYTES,
    )) === null
  )
    return null;
  const listing = await gitQuery(
    root,
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    GIT_LISTING_MAX_OUTPUT_BYTES,
  );
  if (listing === null) return null;
  return new TextDecoder()
    .decode(listing)
    .split('\0')
    .filter(Boolean)
    .map((entry) => resolve(root, entry));
}

/** Whether a root-relative path lies in a directory no scan reads (dependencies, build output). */
export function inSkippedDirectory(relative: string): boolean {
  return relative.split('/').some((segment) => SKIP_DIRECTORIES.has(segment));
}

function insideSkippedDirectory(root: string, file: string): boolean {
  return inSkippedDirectory(file.slice(root.length + 1));
}

export async function collectSourceFiles(
  paths: string[],
  options: { policySources?: boolean } = {},
): Promise<string[]> {
  const files: string[] = [];
  const selected = (file: string) =>
    options.policySources ? SOURCE_EXTENSION.test(file) : ORIGINAL_SOURCE.test(file);

  const visit = async (path: string): Promise<void> => {
    const absolutePath = resolve(path);
    const stat = statSync(absolutePath);
    if (stat.isDirectory()) {
      const visible = await gitVisibleFiles(absolutePath);
      if (visible) {
        for (const file of visible) {
          if (
            selected(file) &&
            !insideSkippedDirectory(absolutePath, file) &&
            existsSync(file)
          ) {
            files.push(file);
          }
        }
        return;
      }
      for (const entry of readdirSync(absolutePath)) {
        if (!SKIP_DIRECTORIES.has(entry)) await visit(resolve(absolutePath, entry));
      }
      return;
    }
    if (selected(absolutePath)) {
      files.push(absolutePath);
    }
  };

  for (const path of paths) await visit(path);
  return files;
}

function parseErrorMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const message = Reflect.get(error, 'message');
    if (typeof message === 'string') return message;
  }
  return String(error);
}

export function findSemanticFindings(
  files: string[],
  options: { root?: string; strictSignals?: StrictSignalsProfile } = {},
): SemanticFinding[] {
  const findings: SemanticFinding[] = [];
  const root = options.root === undefined ? undefined : resolve(options.root);
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const parsed = parseSync(file, source);
    if (parsed.errors.length > 0) {
      throw new Error(
        `Cannot inspect ${file}: ${parsed.errors.map(parseErrorMessage).join('; ')}`,
      );
    }
    if (ORIGINAL_SOURCE.test(file)) inspectNode(parsed.program, source, file, findings);
    if (!semanticNode(parsed.program))
      throw new Error(`Cannot inspect ${file}: program missing`);
    if (
      root !== undefined &&
      options.strictSignals !== undefined &&
      isStrictSignalSubject(file)
    ) {
      findings.push(
        ...findStrictSignalFindings({
          root,
          file,
          source,
          program: parsed.program,
          comments: parsed.comments,
          profile: options.strictSignals,
        }),
      );
    }
    for (const { node, detail } of legacyZodCalls(parsed.program)) {
      findings.push({
        rule: 'no-legacy-zod-api',
        severity: 'error',
        file,
        line: lineOf(source, node.start ?? 0),
        snippet: snippetAt(source, node.start ?? 0, node.end ?? 0),
        detail,
      });
    }
    for (const node of runtimeNamespaces(parsed.program, /\.d\.[cm]?ts$/.test(file))) {
      findings.push({
        rule: 'no-runtime-namespace',
        severity: 'error',
        file,
        line: lineOf(source, node.start ?? 0),
        snippet: snippetAt(source, node.start ?? 0, node.end ?? 0),
      });
    }
    for (const hit of findCalendarVersionZoneHits({
      file,
      source,
      program: parsed.program,
    })) {
      findings.push({
        rule: 'non-utc-release-version-zone',
        severity: 'error',
        file,
        line: hit.line,
        snippet: hit.snippet,
        detail: hit.detail,
      });
    }
  }
  return findings;
}

/**
 * Runs only `non-utc-release-version-zone` over release declaration files outside `rules.scan.roots`
 * (such as `scripts/release/`) so repositories that scan only application `src/` still cannot ship
 * a non-UTC calendar version strategy unnoticed.
 */
export function findCalendarVersionZoneFindings(files: string[]): SemanticFinding[] {
  const findings: SemanticFinding[] = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const parsed = parseSync(file, source);
    if (parsed.errors.length > 0) {
      throw new Error(
        `Cannot inspect ${file}: ${parsed.errors.map(parseErrorMessage).join('; ')}`,
      );
    }
    if (!semanticNode(parsed.program))
      throw new Error(`Cannot inspect ${file}: program missing`);
    for (const hit of findCalendarVersionZoneHits({
      file,
      source,
      program: parsed.program,
    })) {
      findings.push({
        rule: 'non-utc-release-version-zone',
        severity: 'error',
        file,
        line: hit.line,
        snippet: hit.snippet,
        detail: hit.detail,
      });
    }
  }
  return findings;
}
