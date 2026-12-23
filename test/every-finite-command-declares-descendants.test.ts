import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  isCallExpression,
  isConditionalExpression,
  isImportDeclaration,
  isObjectLiteralExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isStringLiteral,
  type Node,
  type ObjectLiteralExpression,
  type SourceFile,
} from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/async';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

const repositoryRoot = path.resolve(import.meta.dir, '..');
const BOUNDARIES_DOCUMENT = 'docs/architecture/package-boundaries.md';
const EXCEPTIONS_HEADING = '### Exceptions to the single process launch';

/** The only files that call `runNativeCommand`: the one runner, and the Quality sites that cannot import it. */
const NATIVE_RUNNER_FILES: readonly string[] = [
  'packages/sdk/src/command.ts',
  'packages/sdk/quality/src/git-query.ts',
  'packages/sdk/quality/src/biome-profile-report.ts',
  'packages/sdk/quality/src/cli-check-policy.ts',
  'packages/sdk/quality/src/test-runner.ts',
  'packages/sdk/quality/src/typescript-coverage.ts',
];

/**
 * The one runner forwards a spec it has already validated: its `runNativeCommand` call states
 * the process-group policy as the spread of that validation (`...group`), where a caller states
 * a literal.
 */
const FORWARDING_RUNNER_FILE = 'packages/sdk/src/command.ts';

interface Policy {
  /** Files allowed to call `runNativeCommand`. */
  nativeRunnerFiles: readonly string[];
  /** Files that may start a process without the runner: the exception table of the boundaries document. */
  rawSpawnFiles: ReadonlySet<string>;
}

interface Finding {
  file: string;
  line: number;
  reason: string;
}

const RUNNERS: readonly string[] = [
  'runNativeCommand',
  'runFiniteCommand',
  'runStageCommand',
  'runTerminalCommand',
];
const DECLARED_DESCENDANTS: readonly string[] = ['terminate-after-leader', 'leave'];

function lineOf(sourceFile: SourceFile, node: Node): number {
  return sourceFile.text.slice(0, node.getStart(sourceFile)).split('\n').length;
}

function propertyNamed(
  literal: ObjectLiteralExpression,
  name: string,
  sourceFile: SourceFile,
): Node | null {
  for (const property of literal.properties)
    if (isPropertyAssignment(property) && property.name.getText(sourceFile) === name)
      return property.initializer;
  return null;
}

function hasProperty(
  literal: ObjectLiteralExpression,
  name: string,
  sourceFile: SourceFile,
): boolean {
  return literal.properties.some(
    (property) =>
      (isPropertyAssignment(property) || isShorthandPropertyAssignment(property)) &&
      property.name.getText(sourceFile) === name,
  );
}

/**
 * Whether `descendants` is decided where it is read: a literal policy, a `{ leave: '<reason>' }`
 * with a stated reason, a choice between such values, or a typed `x.descendants` forwarded from a
 * caller that had to supply it. A spread or a computed value hides the decision.
 */
function declaresDescendants(node: Node, sourceFile: SourceFile): boolean {
  if (isStringLiteral(node)) return DECLARED_DESCENDANTS.includes(node.text);
  if (isConditionalExpression(node))
    return (
      declaresDescendants(node.whenTrue, sourceFile) &&
      declaresDescendants(node.whenFalse, sourceFile)
    );
  if (isPropertyAccessExpression(node))
    return node.name.getText(sourceFile) === 'descendants';
  if (isObjectLiteralExpression(node)) {
    const reason = propertyNamed(node, 'leave', sourceFile);
    return reason !== null && isStringLiteral(reason) && reason.text.trim().length > 0;
  }
  return false;
}

function isLiteralOf(node: Node | null, text: string): boolean {
  return node !== null && isStringLiteral(node) && node.text === text;
}

/**
 * A terminal command: the operator's stdio and the caller's process group, both stated as
 * literals. It has no process group of its own to leave things in, so it states no `descendants`.
 */
function isTerminalCall(
  callee: string,
  literal: ObjectLiteralExpression,
  sourceFile: SourceFile,
): boolean {
  const stdio = propertyNamed(
    literal,
    callee === 'runNativeCommand' ? 'stdio' : 'output',
    sourceFile,
  );
  return (
    (callee === 'runNativeCommand' || callee === 'runFiniteCommand') &&
    isLiteralOf(propertyNamed(literal, 'group', sourceFile), 'caller') &&
    isLiteralOf(stdio, 'inherit')
  );
}

function forwardsValidatedGroup(
  literal: ObjectLiteralExpression,
  sourceFile: SourceFile,
): boolean {
  return literal.properties.some(
    (property) =>
      isSpreadAssignment(property) && property.expression.getText(sourceFile) === 'group',
  );
}

function checkRunnerCall(
  callee: string,
  literal: ObjectLiteralExpression,
  sourceFile: SourceFile,
  forwarding: boolean,
): string | null {
  if (callee === 'runTerminalCommand')
    return hasProperty(literal, 'environment', sourceFile)
      ? null
      : 'runTerminalCommand must state `environment` at the call, not through a spread';
  const descendants = propertyNamed(literal, 'descendants', sourceFile);
  if (forwarding) {
    if (!forwardsValidatedGroup(literal, sourceFile))
      return 'the one runner must forward the validated process-group policy (`...group`)';
  } else if (isTerminalCall(callee, literal, sourceFile)) {
    if (descendants !== null)
      return `${callee} in the caller group states no \`descendants\`: its group is the caller's`;
  } else if (descendants === null || !declaresDescendants(descendants, sourceFile))
    return `${callee} must state a literal \`descendants\` (\`'terminate-after-leader'\` or \`{ leave: '<reason>' }\`) or be a terminal command (\`group: 'caller'\` with inherited ${callee === 'runNativeCommand' ? '`stdio`' : '`output`'})`;
  const required =
    callee === 'runFiniteCommand'
      ? ['environment', 'output']
      : callee === 'runStageCommand'
        ? ['output']
        : [];
  for (const name of required)
    if (!hasProperty(literal, name, sourceFile))
      return `${callee} must state \`${name}\` at the call, not through a spread`;
  if (
    callee !== 'runNativeCommand' &&
    !hasProperty(literal, 'timeoutMs', sourceFile) &&
    !hasProperty(literal, 'signal', sourceFile)
  )
    return `${callee} must state a deadline (\`timeoutMs\` or \`signal\`) at the call`;
  return null;
}

/** Findings of one TypeScript project: calls of the runners and every raw process start. */
async function scanProject(
  api: API,
  root: string,
  configFile: string,
  policy: Policy,
  scope: (relative: string) => boolean,
  rawSeen: Set<string>,
): Promise<Finding[]> {
  const snapshot = await api.updateSnapshot({ openProject: configFile });
  const project = snapshot
    .getProjects()
    .find((entry) => entry.configFileName === configFile);
  if (!project) throw new Error(`typescript did not open ${configFile}`);
  const findings: Finding[] = [];
  for (const absolute of await project.program.getSourceFileNames()) {
    const relative = path.relative(root, absolute);
    if (relative.startsWith('..') || !scope(relative)) continue;
    const sourceFile = await project.program.getSourceFile(absolute);
    if (!sourceFile) continue;
    const found = (node: Node, reason: string) =>
      findings.push({ file: relative, line: lineOf(sourceFile, node), reason });
    const visit = (node: Node): undefined => {
      if (isImportDeclaration(node) && isStringLiteral(node.moduleSpecifier)) {
        const specifier = node.moduleSpecifier.text;
        if (specifier === 'node:child_process' || specifier === 'child_process') {
          rawSeen.add(relative);
          if (!policy.rawSpawnFiles.has(relative))
            found(
              node,
              `${specifier} outside the exception table of ${BOUNDARIES_DOCUMENT}`,
            );
        }
      }
      if (isCallExpression(node)) {
        const callee = node.expression.getText(sourceFile);
        if (callee === 'Bun.spawn' || callee === 'Bun.spawnSync') {
          rawSeen.add(relative);
          if (!policy.rawSpawnFiles.has(relative))
            found(
              node,
              `${callee} outside the exception table of ${BOUNDARIES_DOCUMENT}`,
            );
        }
        const runner = RUNNERS.find((name) => name === callee);
        if (runner) {
          if (
            runner === 'runNativeCommand' &&
            !policy.nativeRunnerFiles.includes(relative)
          )
            found(
              node,
              'runNativeCommand is called by the one runner and the Quality sites only',
            );
          const argument = node.arguments[0];
          if (argument && isObjectLiteralExpression(argument)) {
            const reason = checkRunnerCall(
              runner,
              argument,
              sourceFile,
              runner === 'runNativeCommand' && relative === FORWARDING_RUNNER_FILE,
            );
            if (reason) found(node, reason);
          } else if (runner !== 'runStageCommand') {
            // A stage command passed on as a value was typed `StageOperatorInput`, whose
            // `descendants`, `output` and deadline are required fields of the type.
            found(node, `${runner} must be called with an object literal`);
          }
        }
      }
      node.forEachChild(visit);
      return undefined;
    };
    visit(sourceFile);
  }
  return findings;
}

const isSourceOfOurs = (relative: string) =>
  /^(packages\/[^/]+\/(?:(?:release|quality)\/)?(src|scripts)|scripts)\//.test(
    relative,
  ) && !relative.includes('/node_modules/');

/** The files the exception table names: the first cell of each row of the section, in backticks. */
async function rawSpawnExceptions(): Promise<string[]> {
  const text = await readFile(path.join(repositoryRoot, BOUNDARIES_DOCUMENT), 'utf8');
  const start = text.indexOf(EXCEPTIONS_HEADING);
  if (start < 0) throw new Error(`${BOUNDARIES_DOCUMENT} has no "${EXCEPTIONS_HEADING}"`);
  const rest = text.slice(start + EXCEPTIONS_HEADING.length);
  const next = rest.search(/^#{2,3} /m);
  const section = next < 0 ? rest : rest.slice(0, next);
  const files: string[] = [];
  for (const row of section.split('\n')) {
    if (!row.startsWith('|')) continue;
    const firstCell = row.split('|')[1] ?? '';
    for (const match of firstCell.matchAll(/`([^`]+\.ts)`/g)) {
      const file = match[1];
      if (file) files.push(file);
    }
  }
  return files;
}

async function scanRepository(): Promise<{ findings: Finding[]; stale: string[] }> {
  const listed = await rawSpawnExceptions();
  const policy: Policy = {
    nativeRunnerFiles: NATIVE_RUNNER_FILES,
    rawSpawnFiles: new Set(listed),
  };
  const api = new API({ cwd: repositoryRoot });
  const rawSeen = new Set<string>();
  const scannedDomains = new Set<string>();
  const findings: Finding[] = [];
  try {
    for (const config of ['tsconfig.json', 'packages/sdk/tsconfig.json'])
      findings.push(
        ...(await scanProject(
          api,
          repositoryRoot,
          path.join(repositoryRoot, config),
          policy,
          (relative) => {
            const own = isSourceOfOurs(relative);
            if (own)
              for (const domain of [
                'packages/sdk/src/',
                'packages/sdk/release/src/',
                'packages/sdk/quality/src/',
              ])
                if (relative.startsWith(domain)) scannedDomains.add(domain);
            return own;
          },
          rawSeen,
        )),
      );
  } finally {
    await api.close();
  }
  const unique = new Map(findings.map((entry) => [`${entry.file}:${entry.line}`, entry]));
  expect([...scannedDomains].sort()).toEqual(
    [
      'packages/sdk/src/',
      'packages/sdk/release/src/',
      'packages/sdk/quality/src/',
    ].sort(),
  );
  return {
    findings: [...unique.values()],
    stale: listed.filter((file) => !rawSeen.has(file)),
  };
}

/** A throwaway project whose only source file is `source`, scanned with the repository's own rules. */
async function scanFixture(source: string): Promise<Finding[]> {
  const root = await tempRoot('finite-command-guard-');
  const api = new API({ cwd: root });
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ESNext', module: 'Preserve', types: [] },
        include: ['src/**/*.ts'],
      }),
    );
    await writeFile(path.join(root, 'src/probe.ts'), source);
    return await scanProject(
      api,
      root,
      path.join(root, 'tsconfig.json'),
      { nativeRunnerFiles: [], rawSpawnFiles: new Set() },
      (relative) => relative.startsWith('src/'),
      new Set(),
    );
  } finally {
    await api.close();
  }
}

describe('every finite command states what it leaves behind', () => {
  test('the sources of this repository start processes only through the declared runners', async () => {
    const { findings, stale } = await scanRepository();
    expect(
      findings.map((entry) => `${entry.file}:${entry.line}: ${entry.reason}`),
    ).toEqual([]);
    expect(stale).toEqual([]);
  }, 60_000);

  test('negative control: a call without `descendants` is refused with its file and line', async () => {
    const findings = await scanFixture(
      [
        'declare function runNativeCommand(options: object): unknown;',
        "runNativeCommand({ executable: 'git', capture: true, timeoutMs: 1000 });",
      ].join('\n'),
    );
    expect(findings.map((entry) => `${entry.file}:${entry.line}`)).toEqual([
      'src/probe.ts:2',
      'src/probe.ts:2',
    ]);
    expect(findings.map((entry) => entry.reason).join('\n')).toContain('`descendants`');
  });

  test('positive control: literal decisions pass, a hidden or computed one does not', async () => {
    const literal = await scanFixture(
      [
        'declare function runFiniteCommand(spec: object): unknown;',
        'declare const run: boolean;',
        "runFiniteCommand({ argv: ['git'], environment: 'ambient', descendants: 'terminate-after-leader', output: { capture: { maxBytes: 1 } }, timeoutMs: 1 });",
        "runFiniteCommand({ argv: ['ssh'], environment: 'ambient', descendants: { leave: 'a master that serves the next call' }, output: { capture: { maxBytes: 1 } }, timeoutMs: 1 });",
        "runFiniteCommand({ argv: ['git'], environment: 'ambient', descendants: run ? 'terminate-after-leader' : { leave: 'detached' }, output: { capture: { maxBytes: 1 } }, signal: new AbortController().signal });",
      ].join('\n'),
    );
    const refusals = await scanFixture(
      [
        'declare function runFiniteCommand(spec: object): unknown;',
        'declare const policy: object;',
        "runFiniteCommand({ argv: ['git'], environment: 'ambient', ...policy, output: { capture: { maxBytes: 1 } }, timeoutMs: 1 });",
        "runFiniteCommand({ argv: ['git'], descendants: 'terminate-after-leader', output: { capture: { maxBytes: 1 } }, timeoutMs: 1 });",
        "runFiniteCommand({ argv: ['git'], environment: 'ambient', descendants: 'terminate-after-leader', output: { capture: { maxBytes: 1 } } });",
        "runFiniteCommand({ argv: ['git'], environment: 'ambient', descendants: { leave: '' }, output: { capture: { maxBytes: 1 } }, timeoutMs: 1 });",
      ].join('\n'),
    );
    expect(literal).toEqual([]);
    expect(refusals.map((entry) => entry.line)).toEqual([3, 4, 5, 6]);
  });

  test('a terminal command states the caller group with inherited stdio and no descendants', async () => {
    const accepted = await scanFixture(
      [
        'declare function runNativeCommand(options: object): unknown;',
        'declare function runFiniteCommand(spec: object): unknown;',
        'declare function runTerminalCommand(command: object): unknown;',
        "runNativeCommand({ executable: 'bun', stdio: 'inherit', group: 'caller', signal: new AbortController().signal });",
        "runFiniteCommand({ argv: ['bun'], environment: 'ambient', output: 'inherit', group: 'caller', signal: new AbortController().signal });",
        "runTerminalCommand({ argv: ['bun'], environment: 'ambient' });",
      ].join('\n'),
    );
    const refusals = await scanFixture(
      [
        'declare function runNativeCommand(options: object): unknown;',
        'declare function runFiniteCommand(spec: object): unknown;',
        'declare function runTerminalCommand(command: object): unknown;',
        'declare const policy: object;',
        "runFiniteCommand({ argv: ['bun'], environment: 'ambient', output: 'inherit', group: 'caller', descendants: 'terminate-after-leader', signal: new AbortController().signal });",
        "runFiniteCommand({ argv: ['bun'], environment: 'ambient', output: { capture: { maxBytes: 1 } }, group: 'caller', timeoutMs: 1 });",
        "runFiniteCommand({ argv: ['bun'], environment: 'ambient', output: 'inherit', timeoutMs: 1 });",
        "runNativeCommand({ executable: 'bun', stdio: 'inherit', group: 'caller', descendants: 'leave', timeoutMs: 1 });",
        "runNativeCommand({ executable: 'bun', stdio: 'inherit', timeoutMs: 1 });",
        "runTerminalCommand({ argv: ['bun'], ...policy });",
      ].join('\n'),
    );
    // Which files may call `runNativeCommand` is the other rule; this one reads the call itself.
    const ofTheCall = (entry: Finding) =>
      !entry.reason.startsWith('runNativeCommand is called');
    expect(accepted.filter(ofTheCall)).toEqual([]);
    const refused = refusals.filter(ofTheCall);
    expect(refused.map((entry) => entry.line)).toEqual([5, 6, 7, 8, 9, 10]);
    expect(refused[0]?.reason).toContain('states no `descendants`');
    expect(refused[1]?.reason).toContain('terminal command');
  });

  test('a raw process start outside the exception table is refused', async () => {
    const findings = await scanFixture(
      [
        "import { spawn } from 'node:child_process';",
        "Bun.spawn(['true']);",
        "spawn('true');",
      ].join('\n'),
    );
    expect(findings.map((entry) => entry.line)).toEqual([1, 2]);
  });
});
