import { describe, expect, test } from 'bun:test';
import {
  type AstNode,
  child,
  children,
  identifierName,
  lineAt,
  NOT_PRODUCTION,
  PACKAGE_SOURCE_DIRECTORIES,
  parseSource,
  readFiles,
  regexSource,
  stringField,
  stringValue,
  typescriptFilesUnder,
  walk,
} from './fixtures/source-syntax.ts';

/*
 * A primitive written twice is fixed once: the cursor store lost 87% of a node's CPU in one copy
 * while the other had already been repaired. Each shape below has one owner, and a second writer
 * of it is a second place to forget.
 *
 * A writer is found in the syntax tree, by what the code does and not by how it is spelled: a
 * digest is a call chain that ends in `.digest('hex')` over `createHash('sha256')` whatever the
 * variable is called, a missing path is a comparison of an error's code with `'ENOENT'` in any
 * form (`===`, `case`, a list that `includes` it), and a comment or a message that mentions the
 * shape is not a writer. An earlier version of this file matched the text of one spelling of each,
 * and a copy of `canonicalDigest` with a local `sha256()` in between passed it for a release.
 */

type Detector = (program: AstNode) => AstNode[];

/** The name a call is made by: `f` of `f()` and `g` of `x.g()`. */
function calledName(call: AstNode): string | null {
  const callee = child(call, 'callee');
  if (callee === null) return null;
  if (callee.type === 'MemberExpression' && callee.computed !== true)
    return identifierName(child(callee, 'property'));
  return identifierName(callee);
}

function isCallOf(node: AstNode, name: string): boolean {
  return node.type === 'CallExpression' && calledName(node) === name;
}

function argumentOf(call: AstNode, index: number): AstNode | null {
  return children(call, 'arguments')[index] ?? null;
}

/** Every node of the tree for which `matches` holds, with its ancestors. */
function collect(
  program: AstNode,
  matches: (node: AstNode, ancestors: readonly AstNode[]) => boolean,
): AstNode[] {
  const found: AstNode[] = [];
  walk(program, (node, ancestors) => {
    if (matches(node, ancestors)) found.push(node);
  });
  return found;
}

/** Whether an expression is `createHash('sha256')` or `new Bun.CryptoHasher('sha256')`. */
function startsSha256(node: AstNode): boolean {
  const algorithm = stringValue(argumentOf(node, 0))?.toLowerCase();
  if (algorithm !== 'sha256') return false;
  if (node.type === 'CallExpression') return calledName(node) === 'createHash';
  if (node.type !== 'NewExpression') return false;
  const callee = child(node, 'callee');
  return callee?.type === 'MemberExpression'
    ? identifierName(child(callee, 'property')) === 'CryptoHasher'
    : identifierName(callee) === 'CryptoHasher';
}

/** `createHash('sha256').update(a).update(b).digest('hex')`: the one-shot hex digest of some bytes. */
function isOneShotSha256Hex(call: AstNode): boolean {
  if (calledName(call) !== 'digest' || stringValue(argumentOf(call, 0)) !== 'hex')
    return false;
  let at: AstNode | null = child(child(call, 'callee') ?? call, 'object');
  while (at !== null && at.type === 'CallExpression' && calledName(at) === 'update') {
    const callee = child(at, 'callee');
    at = callee === null ? null : child(callee, 'object');
  }
  return at !== null && startsSha256(at);
}

const comparisons = new Set(['===', '!==', '==', '!=']);

function comparesWith(node: AstNode, text: string): boolean {
  return (
    node.type === 'BinaryExpression' &&
    comparisons.has(stringField(node, 'operator') ?? '') &&
    (stringValue(child(node, 'left')) === text ||
      stringValue(child(node, 'right')) === text)
  );
}

/** The text a literal stands for: a string's value or a regular expression's source. */
function literalText(node: AstNode): string | null {
  if (node.type !== 'Literal') return null;
  return regexSource(node) ?? stringValue(node);
}

interface Primitive {
  /** The sentence of the test: what is decided once. */
  rule: string;
  /** Repository paths that own the shape. */
  owners: readonly string[];
  /** A file that writes the shape and stays, with why; a reason that excuses nothing is refused. */
  exceptions?: Readonly<Record<string, string>>;
  find: Detector;
  /** A source the detector must name, and one it must pass: the control of the detector. */
  bad: string;
  good: string;
}

function memberNamed(node: AstNode | null, name: string): boolean {
  return (
    node?.type === 'MemberExpression' && identifierName(child(node, 'property')) === name
  );
}

/**
 * `O_RDONLY | O_DIRECTORY` and nothing else in the flags: the open of a directory only to flush it.
 * With `O_NOFOLLOW` or another flag the handle is held to walk or anchor a path, not to flush.
 */
function isPlainDirectoryOpen(node: AstNode, ancestors: readonly AstNode[]): boolean {
  if (stringField(node, 'operator') !== '|') return false;
  const outer = ancestors.at(-1);
  if (outer?.type === 'BinaryExpression' && stringField(outer, 'operator') === '|')
    return false;
  const left = child(node, 'left');
  const right = child(node, 'right');
  return (
    (memberNamed(left, 'O_RDONLY') && memberNamed(right, 'O_DIRECTORY')) ||
    (memberNamed(left, 'O_DIRECTORY') && memberNamed(right, 'O_RDONLY'))
  );
}

/**
 * A pattern that is a whole version and nothing else: anchored at both ends, a core of three
 * numbers and, at most, a pre-release or build part. A pattern that finds a version inside a file
 * name or a tag is another job and is not this shape.
 */
const WHOLE_VERSION =
  /^\^(?:\\d\+\\\.\\d\+\\\.\\d\+|\(0\|\[1-9\]\\d\*\)\\\.\(0\|\[1-9\]\\d\*\)\\\.\(0\|\[1-9\]\\d\*\))(?:\(\?:.*)?\$$/u;

/** `path.isAbsolute`, `isAbsolute`, or a function of one value that returns exactly that call. */
function isOnlyAbsoluteCheck(check: AstNode): boolean {
  const named = (node: AstNode | null) =>
    node !== null &&
    (identifierName(node) === 'isAbsolute' ||
      (node.type === 'MemberExpression' &&
        identifierName(child(node, 'property')) === 'isAbsolute'));
  if (named(check)) return true;
  if (check.type !== 'ArrowFunctionExpression' && check.type !== 'FunctionExpression')
    return false;
  const body = child(check, 'body');
  if (body === null) return false;
  const statements = children(body, 'body');
  const returned =
    body.type === 'BlockStatement' && statements.length === 1
      ? child(statements[0] ?? body, 'argument')
      : body;
  return returned?.type === 'CallExpression' && named(child(returned, 'callee'));
}

const SHELL_QUOTE_ESCAPE = "'\\''";

const HELD_DIRECTORY_HANDLES = [
  'packages/sdk/release/src/host-apps/event-journal.ts',
  'packages/sdk/release/src/adapters/pm2-stop-policy-retirement-store.ts',
];

const PRIMITIVES: readonly Primitive[] = [
  {
    rule: 'a POSIX shell quote is written once',
    owners: ['packages/sdk/src/shell-quote.ts'],
    find: (program) =>
      collect(
        program,
        (node) =>
          node.type === 'CallExpression' &&
          children(node, 'arguments').some((a) => stringValue(a) === SHELL_QUOTE_ESCAPE),
      ),
    bad: `const quote = (v: string) => "'" + v.replaceAll("'", "'\\\\''") + "'";`,
    good: `// replaceAll("'", "'\\\\''") is the escape\nconst message = "the quote is '\\\\''";`,
  },
  {
    rule: '"the path is not there" is decided by isMissing, not by comparing an error code with ENOENT',
    owners: ['packages/sdk/src/fs-presence.ts'],
    exceptions: {
      'packages/sdk/src/run-scratch.ts':
        'classifies a failed base into one of five codes that mean "cannot be written", of which ENOENT is one; the question is not whether the path is there',
      'packages/sdk/release/src/node/resident/read-diagnostic.ts':
        'maps an error code to one of several diagnostic labels; the code is the answer, not a presence check',
    },
    find: (program) =>
      collect(program, (node, ancestors) => {
        if (comparesWith(node, 'ENOENT')) return true;
        if (node.type === 'SwitchCase')
          return stringValue(child(node, 'test')) === 'ENOENT';
        const holder = ancestors.at(-1)?.type;
        return (
          node.type === 'ArrayExpression' &&
          (holder === 'MemberExpression' || holder === 'NewExpression') &&
          children(node, 'elements').some((element) => stringValue(element) === 'ENOENT')
        );
      }),
    bad: [
      "const a = (e: unknown) => e instanceof Error && 'code' in e && e.code === 'ENOENT';",
      "const b = (e: unknown) => Reflect.get(Object(e), 'code') === 'ENOENT';",
      "const c = (e: NodeJS.ErrnoException) => { switch (e.code) { case 'ENOENT': return true; } };",
      "const d = (e: NodeJS.ErrnoException) => ['ENOENT', 'ENOTDIR'].includes(e.code ?? '');",
    ].join('\n'),
    good: [
      "// error.code === 'ENOENT' is what isMissing decides",
      'const text = "treated as missing when the code is \'ENOENT\'";',
      "const made = Object.assign(new Error('x'), { code: 'ENOENT' });",
    ].join('\n'),
  },
  {
    rule: 'a file digest that tolerates absence is fileSha256OrNull, and the SHA-256 of a file is fileSha256',
    owners: ['packages/sdk/src/file-sha256.ts'],
    find: (program) =>
      collect(program, (node) => {
        const names = [
          'digestOrNull',
          'fileDigestOrNull',
          'fileDigest',
          'sha256File',
          'hashFile',
        ];
        if (node.type === 'FunctionDeclaration' || node.type === 'VariableDeclarator')
          return names.includes(identifierName(child(node, 'id')) ?? '');
        return false;
      }),
    bad: 'export async function sha256File(file: string) { return file; }',
    good: 'export async function fileSha256(file: string) { return file; }',
  },
  {
    rule: 'the one-shot SHA-256 of bytes is sha256Hex, and of a canonical form canonicalDigest',
    owners: ['packages/sdk/src/canonical-json.ts', 'packages/sdk/src/file-sha256.ts'],
    find: (program) =>
      collect(
        program,
        (node) =>
          node.type === 'CallExpression' &&
          (isOneShotSha256Hex(node) ||
            (calledName(node) === 'sha256Hex' &&
              isCallOf(argumentOf(node, 0) ?? node, 'canonicalJson'))),
      ),
    bad: [
      "import { createHash } from 'node:crypto';",
      "const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');",
      'export const digest = (value: unknown) => sha256(canonicalJson(value));',
      "export const other = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');",
      "export const third = (b: Uint8Array) => new Bun.CryptoHasher('sha256').update(b).digest('hex');",
      'export const copy = (value: unknown) => sha256Hex(canonicalJson(value));',
    ].join('\n'),
    good: [
      "import { createHash } from 'node:crypto';",
      "// createHash('sha256').update(x).digest('hex') is sha256Hex",
      "export function stream(chunks: Uint8Array[]) { const hash = createHash('sha256'); for (const c of chunks) hash.update(c); return hash.digest('hex'); }",
      "export const other = (v: string) => createHash('sha512').update(v).digest('hex');",
      "export const base = (v: string) => createHash('sha256').update(v).digest('base64');",
    ].join('\n'),
  },
  {
    rule: 'an absolute path in a schema is absolutePath, not a refine of path.isAbsolute',
    owners: ['packages/sdk/src/absolute-path.ts'],
    find: (program) =>
      collect(program, (node) => {
        if (!isCallOf(node, 'refine')) return false;
        const check = argumentOf(node, 0);
        if (check === null) return false;
        return isOnlyAbsoluteCheck(check);
      }),
    bad: [
      'export const a = z.string().min(1).refine(path.isAbsolute);',
      "export const b = z.string().refine((value) => path.posix.isAbsolute(value), 'absolute');",
      'export const c = z.string().refine(function (value) { return path.isAbsolute(value); });',
    ].join('\n'),
    good: [
      'export const a = z.string().refine((value) => value.length > 1);',
      '// .refine(path.isAbsolute)',
      'export const relative = z.string().refine((value) => !path.isAbsolute(value));',
      'export const stricter = z.string().refine((value) => path.isAbsolute(value) && value !== "/");',
    ].join('\n'),
  },
  {
    rule: 'flushing a directory is syncDirectory, except on a handle the caller already holds',
    owners: ['packages/sdk/src/sync-directory.ts', ...HELD_DIRECTORY_HANDLES],
    find: (program) =>
      collect(program, (node, ancestors) => {
        if (node.type === 'BinaryExpression')
          return isPlainDirectoryOpen(node, ancestors);
        if (!isCallOf(node, 'sync')) return false;
        const callee = child(node, 'callee');
        const holder = identifierName(callee === null ? null : child(callee, 'object'));
        return (
          holder === 'directory' || holder === 'parent' || holder === 'directoryHandle'
        );
      }),
    bad: [
      'await directory.sync();',
      'const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);',
    ].join('\n'),
    good: [
      'await syncDirectory(dir);',
      '// directory.sync() and O_RDONLY | O_DIRECTORY are written in sync-directory.ts',
      'const anchored = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);',
    ].join('\n'),
  },
  {
    rule: 'where launchctl lives is named by launchctl-stage',
    owners: ['packages/sdk/release/src/supervisor/launchctl-stage.ts'],
    find: (program) => collect(program, (node) => literalText(node) === '/bin/launchctl'),
    bad: "const launchctl = '/bin/launchctl';",
    good: "// '/bin/launchctl' is in launchctl-stage\nconst message = 'run /bin/launchctl print';",
  },
  {
    rule: 'the PM2 listing a release adapter requires is pm2JlistCommand',
    owners: [
      'packages/sdk/release/src/adapters/pm2-jlist-command.ts',
      'packages/sdk/release/src/host-apps/pm2/inventory.ts',
    ],
    find: (program) =>
      collect(program, (node) => {
        if (node.type !== 'Property' || identifierName(child(node, 'key')) !== 'args')
          return false;
        const value = child(node, 'value');
        return (
          value?.type === 'ArrayExpression' &&
          stringValue(children(value, 'elements')[0] ?? null) === 'jlist'
        );
      }),
    bad: "const command = { args: ['jlist'], cwd: '/' };",
    good: "const command = { args: ['jlist-not'], cwd: '/' };\n// args: ['jlist']",
  },
  {
    rule: 'where a header ends is decided by splitFrontmatter',
    owners: ['packages/sdk/src/frontmatter.ts'],
    find: (program) =>
      collect(program, (node) => {
        const text = literalText(node);
        if (text === '---\n' || text === '\n---\n') return true;
        return comparesWith(node, '---');
      }),
    bad: [
      "const a = (t: string) => t.startsWith('---\\n');",
      "const b = (lines: string[]) => lines[0]?.trim() !== '---';",
      "const c = (t: string) => t.indexOf('\\n---\\n');",
    ].join('\n'),
    good: "// a header starts with '---\\n'\nconst rule = 'a table row ---';",
  },
  {
    rule: 'the shape of a document time is written in document-time',
    owners: ['packages/sdk/quality/src/document-time.ts'],
    find: (program) =>
      collect(
        program,
        (node) => literalText(node)?.includes('\\d{2}:\\d{2} [+-]\\d{2}') ?? false,
      ),
    bad: 'const time = /^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} [+-]\\d{2}:\\d{2}$/;',
    good: 'const time = /^\\d{4}-\\d{2}-\\d{2}$/;\n// \\d{2}:\\d{2} [+-]\\d{2} is the offset',
  },
  {
    rule: 'a release version is ReleaseVersionSchema, and a semantic version SemanticVersionSchema, not a regex written again',
    owners: [
      'packages/sdk/src/release-version.ts',
      'packages/sdk/src/semantic-version.ts',
    ],
    find: (program) =>
      collect(program, (node) => {
        const text = regexSource(node);
        return text !== null && WHOLE_VERSION.test(text);
      }),
    bad: [
      'const exact = /^\\d+\\.\\d+\\.\\d+$/;',
      'const pinned = /^\\d+\\.\\d+\\.\\d+(?:-[a-zA-Z0-9.-]+)?$/u;',
    ].join('\n'),
    good: [
      'const part = /^\\d+$/;',
      '// /^\\d+\\.\\d+\\.\\d+$/',
      'const inName = /^stitchdevkit-\\d+\\.\\d+\\.\\d+\\.manifest\\.json$/u;',
      'const tag = /^v\\d+\\.\\d+\\.\\d+$/;',
    ].join('\n'),
  },
];

const sourceFiles = (
  await Promise.all(PACKAGE_SOURCE_DIRECTORIES.map(typescriptFilesUnder))
)
  .flat()
  .filter((file) => !NOT_PRODUCTION.test(file) && !file.endsWith('.d.ts'));
const texts = await readFiles(sourceFiles);
const programs = new Map(
  [...texts].map(([file, text]): [string, AstNode] => [file, parseSource(file, text)]),
);

/** `file:line` of each place outside the owners that writes the shape. */
function writersOf(primitive: Primitive, excusing = true): string[] {
  return sourceFiles
    .filter(
      (file) =>
        !primitive.owners.includes(file) &&
        !(excusing && primitive.exceptions?.[file] !== undefined),
    )
    .flatMap((file) =>
      primitive
        .find(programs.get(file) ?? parseSource(file, ''))
        .map((node) => `${file}:${lineAt(texts.get(file) ?? '', node.start)}`),
    );
}

describe('a shared primitive is written once', () => {
  test('the scan reads the source of the three packages', () => {
    expect(sourceFiles.length).toBeGreaterThan(1000);
    for (const directory of PACKAGE_SOURCE_DIRECTORIES)
      expect(sourceFiles.some((file) => file.startsWith(`${directory}/`))).toBe(true);
  });

  for (const primitive of PRIMITIVES)
    test(primitive.rule, () => {
      expect(writersOf(primitive)).toEqual([]);
    });

  for (const primitive of PRIMITIVES)
    test(`control: the detector for "${primitive.rule}" names the shape and passes a mention`, () => {
      expect(primitive.find(parseSource('bad.ts', primitive.bad)).length).toBeGreaterThan(
        0,
      );
      expect(primitive.find(parseSource('good.ts', primitive.good))).toEqual([]);
    });

  test('an exception names a file that still writes the shape it is excused for', () => {
    for (const primitive of PRIMITIVES) {
      for (const file of Object.keys(primitive.exceptions ?? {})) {
        expect(primitive.owners).not.toContain(file);
        const program = programs.get(file);
        expect(program).toBeDefined();
        if (!program) continue;
        expect(primitive.find(program).length).toBeGreaterThan(0);
      }
    }
  });

  test('every owner named is a source file that exists', () => {
    for (const primitive of PRIMITIVES)
      for (const owner of primitive.owners) expect(sourceFiles).toContain(owner);
  });

  test('the digest detector sees each spelling of the bad source', () => {
    const digest = PRIMITIVES.find((entry) =>
      entry.rule.startsWith('the one-shot SHA-256'),
    );
    expect(digest?.find(parseSource('bad.ts', digest.bad)).length).toBe(4);
  });
});
