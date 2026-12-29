import { describe, expect, test } from 'bun:test';
import {
  isBinaryExpression,
  isCallExpression,
  isCaseClause,
  isElementAccessExpression,
  isIdentifier,
  isPropertyAccessExpression,
  isSwitchStatement,
  isVariableDeclaration,
  type Node,
  type SourceFile,
  SyntaxKind,
} from 'typescript/ast';
import {
  type Detector,
  type Finding,
  scanFixture,
  scanRepository,
} from './fixtures/syntax-scan.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/*
 * An error this repository throws is classified by its type or its `code`, never by its text.
 * A message is operator prose: it carries paths, shas and native detail, and the next edit of its
 * wording must not change what a program does. The failures this guard has seen were all the
 * same shape: the thrower and the classifier were two files, the text was the only contract
 * between them, and rewording one broke the other silently.
 *
 * Two rules, both read from the syntax tree rather than from text, so a comment or a string that
 * mentions them is not a finding:
 *   1. a value that is, or was taken from, an error's `.message` must not be compared, matched,
 *      searched or used as a table key;
 *   2. a foreign tool's `.stderr` must not be matched or searched outside the one module per tool
 *      that reads it (`packages/sdk/release/src/foreign-text/`).
 * A refusal text a script asserts on across a process boundary is the documented exception below.
 */

const FOREIGN_TEXT_DIRECTORY = 'packages/sdk/release/src/foreign-text/';

/** Files that classify text on purpose, each with the reason, which must stay true. */
const EXEMPT: Readonly<Record<string, string>> = {
  'scripts/packaged-cli-suite-smoke.ts':
    'asserts across a process boundary that a refusal of this repository CLI names its cause in its own stderr',
  'scripts/packaged-consumer-next-smoke.ts':
    'asserts across a process boundary that a refusal of this repository CLI names its cause in its own stderr',
  'scripts/packaged-declaration-smoke.ts':
    'asserts across a process boundary that a refusal of this repository CLI names its cause in its own stderr',
};

const STRING_CLASSIFIERS: ReadonlySet<string> = new Set([
  'startsWith',
  'endsWith',
  'includes',
  'match',
  'matchAll',
  'search',
  'indexOf',
  'lastIndexOf',
  'localeCompare',
]);
const COMPARISONS: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.EqualsEqualsToken,
  SyntaxKind.EqualsEqualsEqualsToken,
  SyntaxKind.ExclamationEqualsToken,
  SyntaxKind.ExclamationEqualsEqualsToken,
]);

function lineOf(sourceFile: SourceFile, node: Node): number {
  return sourceFile.text.slice(0, node.getStart(sourceFile)).split('\n').length;
}

/** The syntax tree hands out one object per node, but the typed views differ; position and kind are identity. */
const sameNode = (left: Node, right: Node): boolean =>
  left.kind === right.kind && left.pos === right.pos && left.end === right.end;

/** What a node is used for, when that use classifies its text; `null` for display, logging, forwarding. */
function classification(node: Node, sourceFile: SourceFile): string | null {
  const parent = node.parent;
  if (isPropertyAccessExpression(parent) && sameNode(parent.expression, node)) {
    const method = parent.name.getText(sourceFile);
    if (isCallExpression(parent.parent) && STRING_CLASSIFIERS.has(method))
      return `.${method}(...) over the text`;
    return null;
  }
  if (isBinaryExpression(parent) && COMPARISONS.has(parent.operatorToken.kind)) {
    /* Whether a value is there at all says nothing about its text. */
    const other = sameNode(parent.left, node) ? parent.right : parent.left;
    const absent =
      other.kind === SyntaxKind.NullKeyword ||
      (isIdentifier(other) && other.getText(sourceFile) === 'undefined');
    return absent ? null : 'compared with another value';
  }
  if (isElementAccessExpression(parent) && sameNode(parent.argumentExpression, node))
    return 'used as a table key';
  if (
    isCaseClause(parent) ||
    (isSwitchStatement(parent) && sameNode(parent.expression, node))
  )
    return 'switched on';
  if (
    isCallExpression(parent) &&
    parent.arguments.some((argument) => sameNode(argument, node)) &&
    isPropertyAccessExpression(parent.expression) &&
    ['test', 'exec'].includes(parent.expression.name.getText(sourceFile))
  )
    return 'tested with a regular expression';
  return null;
}

/**
 * A value that holds a thrown error is named for it. The `.message` of anything else — a commit,
 * a captured regular-expression group, a feed entry — is data, and reading it is not this rule's
 * business; the name is what the syntax tree offers to tell them apart.
 */
const ERROR_NAME =
  /^(?:e|err|error|errors|cause|failure|exception|thrown|caught|rejection|reason)$|(?:Error|Failure|Cause|Exception)$/u;

const isMessageAccess = (node: Node, sourceFile: SourceFile): boolean => {
  if (!isPropertyAccessExpression(node) || node.name.getText(sourceFile) !== 'message')
    return false;
  const receiver = node.expression;
  const name = isPropertyAccessExpression(receiver)
    ? receiver.name.getText(sourceFile)
    : isIdentifier(receiver)
      ? receiver.getText(sourceFile)
      : '';
  return ERROR_NAME.test(name);
};

const FUNCTIONS: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.ArrowFunction,
  SyntaxKind.FunctionExpression,
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.MethodDeclaration,
]);

/**
 * Whether `node` reads an error's message. With `ownValueOnly`, a message read inside a nested
 * function (a callback that logs) is not the value of `node`, so it does not count.
 */
function containsMessageAccess(
  node: Node,
  sourceFile: SourceFile,
  ownValueOnly = false,
): boolean {
  let found = false;
  const visit = (child: Node): undefined => {
    if (ownValueOnly && FUNCTIONS.has(child.kind)) return undefined;
    if (isMessageAccess(child, sourceFile)) found = true;
    if (!found) child.forEachChild(visit);
    return undefined;
  };
  visit(node);
  return found;
}

/** The findings of one source text: the two rules above. */
function inspectSource(file: string, sourceFile: SourceFile): Finding[] {
  const findings: Finding[] = [];
  const found = (node: Node, reason: string) =>
    findings.push({ file, line: lineOf(sourceFile, node), reason });
  /*
   * Names bound from a message anywhere in the file, at their declaration
   * (`const detail = error.message`) or by a later assignment (`fell = error.message`).
   */
  const derived = new Set<string>();
  const collect = (node: Node): undefined => {
    if (
      isVariableDeclaration(node) &&
      isIdentifier(node.name) &&
      node.initializer &&
      containsMessageAccess(node.initializer, sourceFile)
    )
      derived.add(node.name.getText(sourceFile));
    if (
      isBinaryExpression(node) &&
      node.operatorToken.kind === SyntaxKind.EqualsToken &&
      isIdentifier(node.left) &&
      containsMessageAccess(node.right, sourceFile, true)
    )
      derived.add(node.left.getText(sourceFile));
    node.forEachChild(collect);
    return undefined;
  };
  collect(sourceFile);
  const visit = (node: Node): undefined => {
    if (isMessageAccess(node, sourceFile)) {
      const use = classification(node, sourceFile);
      if (use) found(node, `an error message is ${use}`);
    } else if (isIdentifier(node) && derived.has(node.getText(sourceFile))) {
      const use = classification(node, sourceFile);
      if (use)
        found(
          node,
          `\`${node.getText(sourceFile)}\` holds an error message and is ${use}`,
        );
    } else if (
      isPropertyAccessExpression(node) &&
      node.name.getText(sourceFile) === 'stderr' &&
      !file.startsWith(FOREIGN_TEXT_DIRECTORY)
    ) {
      const use = classification(node, sourceFile);
      if (use)
        found(
          node,
          `a foreign tool's stderr is ${use} outside ${FOREIGN_TEXT_DIRECTORY}`,
        );
    }
    node.forEachChild(visit);
    return undefined;
  };
  visit(sourceFile);
  return findings;
}

const CLASSIFIED_TEXT: Detector = {
  mentions: /\b(?:message|stderr)\b/u,
  inspect: inspectSource,
};

const isSourceOfOurs = (relative: string) =>
  /^(packages\/[^/]+\/(?:(?:release|quality)\/)?(src|scripts|templates)|scripts)\//.test(
    relative,
  ) && !relative.includes('/node_modules/');

let scannedSources: ReturnType<typeof scanRepository> | undefined;
const scanOurSources = () =>
  (scannedSources ??= scanRepository(isSourceOfOurs, CLASSIFIED_TEXT));

/** A throwaway project whose only source file is `source`, read with the repository's own rules. */
async function scanProbe(source: string, file = 'src/probe.ts'): Promise<Finding[]> {
  return scanFixture(
    await tempRoot('message-classification-guard-'),
    source,
    CLASSIFIED_TEXT,
    file,
  );
}

describe('an error of ours is classified by its type, never by its text', () => {
  test('no source of this repository classifies an error message or a foreign tool stderr', async () => {
    const { findings, scanned } = await scanOurSources();
    /* The scan must have read the tree: a guard that scanned nothing passes everything. */
    expect(scanned.size).toBeGreaterThan(300);
    expect(scanned.has('packages/sdk/release/src/node/update/update.ts')).toBe(true);
    const unexcused = findings.filter((entry) => !(entry.file in EXEMPT));
    expect(
      unexcused.map((entry) => `${entry.file}:${entry.line}: ${entry.reason}`),
    ).toEqual([]);
  }, 120_000);

  test('every exemption still excuses a finding, and states why', async () => {
    const { findings } = await scanOurSources();
    for (const [file, reason] of Object.entries(EXEMPT)) {
      expect(reason.length).toBeGreaterThan(20);
      expect(
        findings.some((entry) => entry.file === file),
        `${file} is exempt but no longer classifies any text`,
      ).toBe(true);
    }
  }, 120_000);

  test('positive control: every form of classifying a message is found, with its line', async () => {
    const findings = await scanProbe(
      [
        'declare const error: Error;',
        "if (error.message.startsWith('limit:')) throw error;",
        "if (error.message === 'limit') throw error;",
        'if (/limit/.test(error.message)) throw error;',
        'const table: Record<string, number> = { limit: 1 };',
        'const code = table[error.message];',
        'switch (error.message) { case "limit": break; }',
        'const detail = error instanceof Error ? error.message : String(error);',
        "if (detail.includes('limit')) throw error;",
        'declare const outcome: { stderr: string };',
        "if (outcome.stderr.includes('not found')) throw error;",
        'let fell: string | null = null;',
        'fell = error.message;',
        "if (fell.includes('after')) throw error;",
      ].join('\n'),
    );
    expect(findings.map((entry) => entry.line)).toEqual([2, 3, 4, 6, 7, 9, 11, 14]);
    expect(findings.map((entry) => entry.reason).join('\n')).toContain(
      '`detail` holds an error message',
    );
  });

  test('negative control: displaying, forwarding and nesting a message are not classification', async () => {
    const findings = await scanProbe(
      [
        'declare const error: Error;',
        'declare function log(...values: unknown[]): void;',
        'log(error.message);',
        'const wrapped = new Error("failed: " + error.message, { cause: error });',
        'const record = { message: error.message, detail: error.message.slice(0, 80) };',
        'const text = error instanceof Error ? error.message : String(error);',
        'log(text, text.length);',
        'const lines = error.message.split("\\n");',
        'if (error instanceof RangeError || error.name === "AbortError") log(lines);',
        '// error.message.startsWith("limit") is only mentioned in a comment',
        'const prose = "error.message === limit";',
        'declare const outcome: { stderr: string };',
        'log(outcome.stderr);',
        'let fell: string | null = null;',
        'fell = error.message;',
        'if (fell === null || fell !== undefined) log(fell);',
        'let state = "open";',
        'state = run(() => log(error.message));',
        'declare function run(f: () => void): string;',
        'if (state === "sealed") log(state);',
      ].join('\n'),
    );
    expect(findings).toEqual([]);
  });

  test('the one module per foreign tool may read its stderr, and nothing else may', async () => {
    const source = [
      'declare const outcome: { stderr: string };',
      "export const unknown = /not found/i.test(outcome.stderr) || outcome.stderr.includes('x');",
    ].join('\n');
    expect(
      await scanProbe(source, 'packages/sdk/release/src/foreign-text/pm2.ts'),
    ).toEqual([]);
    expect(
      (await scanProbe(source, 'packages/sdk/release/src/pm2-handoff.ts')).map(
        (entry) => entry.line,
      ),
    ).toEqual([2, 2]);
  });
});
