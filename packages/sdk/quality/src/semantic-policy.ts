import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { parseSync } from 'oxc-parser';
import { gitQuery } from './git-query.ts';
import type { StrictSignalsProfile } from './passport-rules-schema.ts';
import {
  lineOf,
  type SourceComment,
  semanticChildren,
  semanticNode,
  snippetAt,
} from './semantic-ast.ts';
import { attachedComments } from './semantic-attached-comments.ts';
import { findCalendarVersionZoneHits } from './semantic-calendar-version-zone.ts';
import { findCjsDirnameFindings } from './semantic-cjs-dirname.ts';
import type { PackageModuleType } from './semantic-cjs-dirname-scope.ts';
import {
  judgeEmptyDefault,
  TypeDeclarations,
  type TypeModule,
} from './semantic-empty-default-types.ts';
import {
  endlessTopLevelWaits,
  forgottenAssertionAwaits,
} from './semantic-forgotten-awaits.ts';
import { forgottenBackticks } from './semantic-forgotten-backticks.ts';
import { unexplainedLoads } from './semantic-load-on-demand.ts';
import type { MarkedHit } from './semantic-marked-hits.ts';
import { nameAliases } from './semantic-name-aliases.ts';
import { runtimeNamespaces } from './semantic-namespaces.ts';
import { programsCompiledInPlace } from './semantic-program-compile.ts';
import { programFoldersByHand } from './semantic-program-folder.ts';
import { ProgramNames } from './semantic-program-names.ts';
import {
  SEMANTIC_RULES,
  type SemanticRule,
  type SemanticRuleId,
} from './semantic-rule-registry.ts';
import { serviceAppsInApplications } from './semantic-service-app-place.ts';
import {
  findStrictSignalFindings,
  isStrictSignalSubject,
  TOLERATES_MARKER,
} from './semantic-strict-signals.ts';
import {
  TEST_DIRECTORY,
  TEST_FILE,
  TEST_SUPPORT_FILE,
} from './semantic-test-weakening.ts';
import { uncheckedJsonTypes } from './semantic-unchecked-json.ts';
import { legacyZodCalls } from './semantic-zod.ts';
import {
  inSkippedDirectory,
  isSkippedDirectory,
  ORIGINAL_SOURCE,
} from './source-folders.ts';

const SOURCE_EXTENSION = /\.[cm]?[jt]sx?$/;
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

export function semanticRule(id: SemanticRuleId): SemanticRule {
  const rule = SEMANTIC_RULES.find((candidate) => candidate.id === id);
  if (!rule) throw new Error(`Unknown semantic rule: ${id}`);
  return rule;
}

export interface SemanticFinding {
  rule: SemanticRuleId;
  /**
   * `unchecked`: the rule could not judge the line (its type is not readable here). It is not a
   * finding, and it is said as a count, so «not known» never reads as «clean» nor as «defect».
   */
  severity: 'warning' | 'error' | 'unchecked';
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
 * An empty handler whose statement carries `// tolerates: <reason>` (above it, at the end of its
 * line, or inside the call) is explained, as it is to the strict signals: one marker says an outcome
 * is accepted on purpose, wherever a rule meets it.
 */
function toleratedAt(
  source: string,
  node: AstNode,
  comments: readonly SourceComment[],
): boolean {
  const start = node.start ?? 0;
  return attachedComments(source, comments, start, node.end ?? start).some((comment) =>
    TOLERATES_MARKER.test(comment.value),
  );
}

/** What a scan of one file reads its named types through. */
interface TypeScope {
  module: TypeModule;
  types: TypeDeclarations;
}

function inspectParameters(
  parameters: unknown[],
  source: string,
  file: string,
  findings: SemanticFinding[],
  scope: TypeScope,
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
    const judgement = judgeEmptyDefault(
      parameter.left.typeAnnotation,
      isEmptyObject ? 'object' : 'array',
      scope.module,
      scope.types,
    );
    if (judgement === 'whole') continue;

    const start = parameter.start ?? 0;
    const end = parameter.end ?? start;
    findings.push({
      rule: 'domain-empty-default',
      severity: judgement === 'partial' ? 'warning' : 'unchecked',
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
function holdsDomainDefaults(relative: string): boolean {
  return !TEST_FILE.test(relative) && !TEST_SUPPORT_FILE.test(relative);
}

/** Code a product runs: a test loads late and trusts its own JSON on purpose. */
export function isProductSource(relative: string): boolean {
  return holdsDomainDefaults(relative) && !TEST_DIRECTORY.test(relative);
}

function inspectNode(
  node: unknown,
  source: string,
  file: string,
  findings: SemanticFinding[],
  scope: TypeScope & { domain: boolean; comments: readonly SourceComment[] },
): void {
  if (Array.isArray(node)) {
    for (const child of node) inspectNode(child, source, file, findings, scope);
    return;
  }
  if (!isNode(node)) return;

  if (FUNCTION_TYPES.has(node.type) && Array.isArray(node.params) && scope.domain) {
    inspectParameters(node.params, source, file, findings, scope);
  }

  let block: AstNode | undefined;
  if (
    node.type === 'TryStatement' &&
    isNode(node.handler) &&
    isEmptyBlock(node.handler.body)
  ) {
    block = node.handler.body;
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

  if (
    block &&
    !hasExplanation(source, block) &&
    !toleratedAt(source, node, scope.comments)
  ) {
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

  for (const child of semanticChildren(node))
    inspectNode(child, source, file, findings, scope);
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
        if (!isSkippedDirectory(entry)) await visit(resolve(absolutePath, entry));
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

/**
 * What every file says by itself. `clean` is told of each one without a finding that asked no other module: read
 * again with the same rules and manifests, it says the same, so a caller may leave it out.
 */
export function findSemanticFindings(
  files: readonly string[],
  options: {
    root?: string;
    strictSignals?: StrictSignalsProfile;
    clean?: (file: string) => void;
  } = {},
): SemanticFinding[] {
  const findings: SemanticFinding[] = [];
  const root = options.root === undefined ? undefined : resolve(options.root);
  const types = new TypeDeclarations();
  const packageTypeCache = new Map<string, PackageModuleType>();
  const programs = new ProgramNames();
  for (const file of files) {
    const [found, asked] = [findings.length, types.asked];
    const source = readFileSync(file, 'utf8');
    const parsed = parseSync(file, source);
    if (parsed.errors.length > 0) {
      throw new Error(
        `Cannot inspect ${file}: ${parsed.errors.map(parseErrorMessage).join('; ')}`,
      );
    }
    if (ORIGINAL_SOURCE.test(file))
      inspectNode(parsed.program, source, file, findings, {
        module: types.module(file, parsed.program.body) ?? { file, body: [] },
        types,
        domain: holdsDomainDefaults(root === undefined ? file : relative(root, file)),
        comments: parsed.comments,
      });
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
    const { program, comments } = parsed;
    const report = (rule: SemanticRuleId, hits: readonly MarkedHit[]) =>
      findings.push(
        ...hits.map((hit) => ({ rule, severity: 'error', file, ...hit }) as const),
      );
    const isProduct = isProductSource(root === undefined ? file : relative(root, file));
    report('forgotten-assertion-await', forgottenAssertionAwaits(program, source));
    report('endless-top-level-await', endlessTopLevelWaits(program, source, comments));
    report(
      'program-compiled-in-place',
      programsCompiledInPlace(program, source, comments, isProduct),
    );
    if (isProduct) {
      report('load-on-demand-reason', unexplainedLoads(program, source, comments));
      report('unchecked-json-type', uncheckedJsonTypes(program, source, comments));
      report('forgotten-backticks', forgottenBackticks(program, source, comments));
      report(
        'service-app-in-applications',
        serviceAppsInApplications(program, source, comments),
      );
      report(
        'program-folder-by-hand',
        programFoldersByHand(program, source, comments, programs.of(file, root)),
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
    const aliases = nameAliases(parsed.program, source, parsed.comments);
    for (const { node, detail } of aliases.aliases) {
      findings.push({
        rule: 'name-alias',
        severity: 'error',
        file,
        line: lineOf(source, node.start ?? 0),
        snippet: snippetAt(source, node.start ?? 0, node.end ?? 0),
        detail,
      });
    }
    for (const comment of aliases.idleExemptions) {
      findings.push({
        rule: 'name-alias',
        severity: 'error',
        file,
        line: lineOf(source, comment.start),
        snippet: snippetAt(source, comment.start, comment.end),
        detail: 'This // alias: reason excuses no second name: remove it.',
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
    for (const hit of findCjsDirnameFindings({
      file,
      ...(root === undefined ? {} : { root }),
      source,
      program: parsed.program,
      comments: parsed.comments,
      packageTypeCache,
    })) {
      findings.push({
        rule: 'no-cjs-dirname-filename',
        severity: 'error',
        file,
        line: hit.line,
        snippet: hit.snippet,
        detail: hit.detail,
      });
    }
    if (findings.length === found && types.asked === asked) options.clean?.(file);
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
