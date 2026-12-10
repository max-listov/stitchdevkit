import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { NATIVE_LANE_FILES } from '../scripts/native-conformance.ts';
import {
  CORE_LANE_TESTS,
  RELEASE_LANE_TESTS,
} from '../scripts/runtime-generation-lane.ts';
import { runProcessSync } from './fixtures/run-process.ts';
import {
  type AstNode,
  child,
  children,
  identifierName,
  parseSource,
  repositoryRoot,
  stringField,
  stringValue,
  walk,
} from './fixtures/source-syntax.ts';

/*
 * A test that needs root or a running systemd runs only inside a native lane (`needs.root()` and
 * `needs.systemd()` say so, `test/fixtures/native-required.ts`): the ordinary stages run as the
 * unprivileged gate account and skip it, and a root shell outside the lane skips it too. A file
 * of such tests that no lane lists is therefore executed nowhere while every lane reports green:
 * one such file was red under root from 0.293.1 to 0.309.3.
 *
 * So every test file that asks for root or systemd, itself or through a test module it imports,
 * that starts the native fixture (`nativeScopeCommand`), or that asks which systemd manager places
 * a scope (`MISSING_RUN_MANAGER`, `AVAILABLE_RUN_MANAGER`: the unprivileged gate account has none,
 * so those tests skip there too), is named by a lane: the native lane
 * (`scripts/native-conformance.ts`) or the installed lane (`scripts/runtime-generation-lane.ts`).
 * Every name a lane lists is a file that exists. `needs` passed on under another name, or
 * destructured, is read as asking for everything it can ask for, since the guard cannot follow it.
 */

const NATIVE_MEMBERS = new Set(['root', 'systemd']);
const RUN_MANAGER_FACTS = new Set(['MISSING_RUN_MANAGER', 'AVAILABLE_RUN_MANAGER']);
const RUN_MANAGER_MODULE = '/available-run-manager.ts';
const NATIVE_REQUIRED_MODULE = '/native-required.ts';

/** The name a member expression reads, plain (`needs.root`) or computed with a string (`needs['root']`). */
function memberName(node: AstNode): string | null {
  const property = child(node, 'property');
  return node.computed === true ? stringValue(property) : identifierName(property);
}

/** Whether a declaration takes a native member out of `needs`, or `needs` itself under another name. */
function aliasesNativeNeeds(declarator: AstNode): boolean {
  if (identifierName(child(declarator, 'init')) !== 'needs') return false;
  const id = child(declarator, 'id');
  if (id?.type !== 'ObjectPattern') return true;
  return children(id, 'properties').some((property) => {
    if (property.type !== 'Property') return true;
    const key = child(property, 'key');
    return NATIVE_MEMBERS.has(identifierName(key) ?? stringValue(key) ?? '');
  });
}

/**
 * Whether an import takes what the guard cannot follow by name: the systemd-manager facts the
 * run-manager fixture resolves at import, `needs` under another name, or either module whole
 * (`import * as nr`), whose members are then read as `nr.needs.root()` or `nr.MISSING_RUN_MANAGER`.
 */
function importsNativeFact(declaration: AstNode): boolean {
  const source = stringValue(child(declaration, 'source')) ?? '';
  const runManager = source.endsWith(RUN_MANAGER_MODULE);
  if (!runManager && !source.endsWith(NATIVE_REQUIRED_MODULE)) return false;
  return children(declaration, 'specifiers').some((specifier) => {
    if (specifier.type === 'ImportNamespaceSpecifier') return true;
    const imported = identifierName(child(specifier, 'imported')) ?? '';
    if (runManager) return RUN_MANAGER_FACTS.has(imported);
    return imported === 'needs' && identifierName(child(specifier, 'local')) !== 'needs';
  });
}

/**
 * Files that call `needs.root()` without needing root: each with the reason. An exemption that
 * excuses nothing is refused, so it cannot outlive its reason.
 */
const EXEMPT: ReadonlyMap<string, string> = new Map([
  [
    'packages/sdk/release/test/native-required.test.ts',
    'tests the requirement helper itself: it asserts what needs.root() answers and starts nothing privileged',
  ],
]);

/**
 * Whether `source` asks for root, systemd or a systemd manager, or starts the native fixture, in
 * its own code.
 */
export function asksForNativeHost(file: string, source: string): boolean {
  let asks = false;
  walk(parseSource(file, source), (node: AstNode) => {
    if (asks) return;
    if (node.type === 'CallExpression')
      asks = identifierName(child(node, 'callee')) === 'nativeScopeCommand';
    else if (node.type === 'MemberExpression')
      asks =
        identifierName(child(node, 'object')) === 'needs' &&
        NATIVE_MEMBERS.has(memberName(node) ?? '');
    else if (node.type === 'VariableDeclarator') asks = aliasesNativeNeeds(node);
    else if (node.type === 'ImportDeclaration') asks = importsNativeFact(node);
  });
  return asks;
}

function relativeImports(file: string, source: string): string[] {
  const imports: string[] = [];
  walk(parseSource(file, source), (node: AstNode) => {
    if (node.type !== 'ImportDeclaration' || stringField(node, 'importKind') === 'type')
      return;
    const specifier = stringValue(child(node, 'source'));
    if (specifier?.startsWith('.') && specifier.endsWith('.ts'))
      imports.push(path.normalize(path.join(path.dirname(file), specifier)));
  });
  return imports;
}

const sources = new Map<string, string>();
function sourceOf(file: string): string {
  let text = sources.get(file);
  if (text === undefined) {
    text = readFileSync(path.join(repositoryRoot, file), 'utf8');
    sources.set(file, text);
  }
  return text;
}

const verdicts = new Map<string, boolean>();
/** Whether `file`, or a test module it imports, asks for a native host. Production code never does. */
function isNative(file: string, visiting: Set<string> = new Set()): boolean {
  const known = verdicts.get(file);
  if (known !== undefined) return known;
  if (visiting.has(file)) return false;
  visiting.add(file);
  const source = sourceOf(file);
  const native =
    asksForNativeHost(file, source) ||
    relativeImports(file, source).some((dependency) =>
      dependency.includes(`${path.sep}test${path.sep}`) ||
      dependency.startsWith(`test${path.sep}`)
        ? existsSync(path.join(repositoryRoot, dependency)) &&
          isNative(dependency, visiting)
        : false,
    );
  verdicts.set(file, native);
  return native;
}

const LANE_FILES: readonly string[] = [
  ...NATIVE_LANE_FILES,
  ...RELEASE_LANE_TESTS.map((name) => `packages/sdk/release/test/${name}`),
  ...CORE_LANE_TESTS.map((name) => `packages/sdk/test/${name}`),
];

const testFiles = runProcessSync(
  ['git', 'ls-files', '--cached', '--others', '--exclude-standard', '*.test.ts'],
  repositoryRoot,
)
  .stdout.split('\n')
  .filter(
    (file) => file.endsWith('.test.ts') && existsSync(path.join(repositoryRoot, file)),
  );

describe('a test that needs root or systemd runs in a native lane', () => {
  test('the detector sees a root or systemd requirement and the native fixture, and nothing else', () => {
    expect(
      asksForNativeHost(
        'a.ts',
        'testRequiring(missingFrom(needs.linux(), needs.root()));',
      ),
    ).toBe(true);
    expect(asksForNativeHost('a.ts', 'const missing = needs.systemd();')).toBe(true);
    expect(asksForNativeHost('a.ts', 'await nativeScopeCommand(argv, scratch);')).toBe(
      true,
    );
    for (const asking of [
      "testRequiring(needs['root']());",
      'const { root } = needs; testRequiring(root());',
      'const { systemd: s } = needs;',
      'const { ...all } = needs;',
      'const n = needs; testRequiring(n.root());',
      'const check = needs.root; testRequiring(check());',
      "import { MISSING_RUN_MANAGER } from './fixtures/available-run-manager.ts'; testRequiring(MISSING_RUN_MANAGER);",
      "import { AVAILABLE_RUN_MANAGER as m } from '../../../../test/fixtures/available-run-manager.ts';",
      "import { needs as n } from '../../../../test/fixtures/native-required.ts'; testRequiring(n.root());",
      "import * as nr from './fixtures/native-required.ts'; testRequiring(nr.needs.root());",
      "import * as m from './fixtures/available-run-manager.ts'; testRequiring(m.MISSING_RUN_MANAGER);",
    ])
      expect(asksForNativeHost('a.ts', asking), asking).toBe(true);
    expect(asksForNativeHost('a.ts', 'testRequiring(needs.linux());')).toBe(false);
    expect(asksForNativeHost('a.ts', 'const { linux, node } = needs;')).toBe(false);
    expect(
      asksForNativeHost(
        'a.ts',
        "import { needs, testRequiring } from './fixtures/native-required.ts'; testRequiring(needs.linux());",
      ),
    ).toBe(false);
    expect(
      asksForNativeHost(
        'a.ts',
        "import { probeAvailableRunManager } from './fixtures/available-run-manager.ts';",
      ),
    ).toBe(false);
    expect(
      asksForNativeHost(
        'a.ts',
        "// needs.root() in a comment\nconst s = 'needs.root()';",
      ),
    ).toBe(false);
  });

  test('every test file that asks for root or systemd is listed by a lane', () => {
    const lanes = new Set(LANE_FILES);
    const outside = testFiles.filter(
      (file) => !lanes.has(file) && !EXEMPT.has(file) && isNative(file),
    );
    expect(outside).toEqual([]);
  });

  test('every name a lane lists is a test file of the repository', () => {
    expect(LANE_FILES.filter((file) => !testFiles.includes(file))).toEqual([]);
    // A file may run in both lanes (from source, then from the packed archive), once in each.
    for (const lane of [NATIVE_LANE_FILES, RELEASE_LANE_TESTS, CORE_LANE_TESTS])
      expect(lane.filter((file, index) => lane.indexOf(file) !== index)).toEqual([]);
  });

  test('every exemption excuses a file that would otherwise be refused', () => {
    expect([...EXEMPT.keys()].filter((file) => !isNative(file))).toEqual([]);
  });
});
