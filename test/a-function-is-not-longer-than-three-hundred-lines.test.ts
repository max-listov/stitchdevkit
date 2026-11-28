import { describe, expect, test } from 'bun:test';
import {
  type AstNode,
  child,
  identifierName,
  lineAt,
  NOT_PRODUCTION,
  PACKAGE_SOURCE_DIRECTORIES,
  parseSource,
  readFiles,
  typescriptFilesUnder,
  walk,
} from './fixtures/source-syntax.ts';

/*
 * A file is cut under five hundred lines and its three-hundred-line function is not: 0.235 left
 * `applyDeploymentRoute` at 430 lines and `createRuntimeOwnerWireClient` at 464 inside files that
 * all passed a length limit, and many small files that exist only to stay under a limit while a
 * long function lives inside one are not decomposition. This guard measures the function: the
 * lines from where it starts to where it ends, in the production code of the three packages and
 * the repository scripts.
 *
 * A function that is longer today is listed in `LONG_FUNCTIONS` with the most lines it may have
 * and why it stays. The list only gets shorter: a function that grows past its maximum is refused,
 * and one that is cut to the limit must leave the list, so a listing never excuses nothing.
 */

const LIMIT = 300;

/** A function longer than the limit, the lines it may not grow past, and why it stays. */
interface Allowance {
  maximum: number;
  reason: string;
}

const LONG_FUNCTIONS: Readonly<Record<string, Allowance>> = {};

const FUNCTION_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

interface LongFunction {
  /** `file::name`, the key of an allowance. */
  key: string;
  line: number;
  lines: number;
}

/** What a function is called: its own name, or the binding, property or method it is the value of. */
function functionName(node: AstNode, parent: AstNode | undefined): string {
  const own = identifierName(child(node, 'id'));
  if (own !== null) return own;
  if (parent === undefined) return '<anonymous>';
  return (
    identifierName(child(parent, 'id')) ??
    identifierName(child(parent, 'key')) ??
    identifierName(child(parent, 'left')) ??
    '<anonymous>'
  );
}

/** Every function of a file that spans more than `limit` lines. */
function longFunctions(file: string, text: string, limit: number): LongFunction[] {
  const found: LongFunction[] = [];
  walk(parseSource(file, text), (node, ancestors) => {
    if (!FUNCTION_TYPES.has(node.type)) return;
    const first = lineAt(text, node.start);
    const lines = lineAt(text, node.end) - first + 1;
    if (lines > limit)
      found.push({
        key: `${file}::${functionName(node, ancestors.at(-1))}`,
        line: first,
        lines,
      });
  });
  return found;
}

const files = (
  await Promise.all([...PACKAGE_SOURCE_DIRECTORIES, 'scripts'].map(typescriptFilesUnder))
)
  .flat()
  .filter((file) => !NOT_PRODUCTION.test(file) && !file.endsWith('.d.ts'));
const texts = await readFiles(files);
const longest = [...texts].flatMap(([file, text]) => longFunctions(file, text, LIMIT));

type Kind = 'declaration' | 'arrow' | 'method';
const KINDS: Kind[] = ['declaration', 'arrow', 'method'];

/** A function of `count` lines, written as the given kind of source. */
function functionOf(count: number, kind: Kind): string {
  const body = Array.from({ length: count - 2 }, (_, index) => `  step(${index});`);
  if (kind === 'declaration') return ['function long() {', ...body, '}'].join('\n');
  if (kind === 'arrow') return ['const long = () => {', ...body, '};'].join('\n');
  return ['class C {', 'long() {', ...body, '}', '}'].join('\n');
}

describe('a function is not longer than three hundred lines', () => {
  test('the scan reads the production code of the packages and the scripts', () => {
    expect(texts.size).toBeGreaterThan(1000);
    expect([...texts.keys()].some((file) => file.startsWith('scripts/'))).toBe(true);
  });

  test('no function passes the limit beyond what the list allows', () => {
    const refused = longest.flatMap((entry) => {
      const allowance = LONG_FUNCTIONS[entry.key];
      if (allowance === undefined)
        return [`${entry.key}:${entry.line} is ${entry.lines} lines and is not listed`];
      return entry.lines > allowance.maximum
        ? [
            `${entry.key}:${entry.line} grew to ${entry.lines} lines, past ${allowance.maximum}`,
          ]
        : [];
    });
    expect(refused).toEqual([]);
  });

  test('a listed function is still longer than the limit, and every listing has a reason', () => {
    const measured = new Map(
      longest.map((entry): [string, number] => [entry.key, entry.lines]),
    );
    const stale = Object.entries(LONG_FUNCTIONS).flatMap(([key, allowance]) => {
      const lines = measured.get(key);
      if (allowance.reason.trim() === '') return [`${key} has no reason`];
      if (lines === undefined) return [`${key} is within the limit or gone: remove it`];
      return allowance.maximum > lines
        ? [`${key} is ${lines} lines: lower its maximum from ${allowance.maximum}`]
        : [];
    });
    expect(stale).toEqual([]);
  });

  test('positive control: a function past the limit is named in every way a function is written', () => {
    for (const kind of KINDS) {
      const found = longFunctions('probe.ts', functionOf(LIMIT + 1, kind), LIMIT);
      expect(found.map((entry) => [entry.key, entry.lines])).toEqual([
        ['probe.ts::long', LIMIT + 1],
      ]);
    }
  });

  test('negative control: a function at the limit, and a long file of short functions, are clean', () => {
    for (const kind of KINDS)
      expect(longFunctions('probe.ts', functionOf(LIMIT, kind), LIMIT)).toEqual([]);
    const many = Array.from(
      { length: 200 },
      (_, index) => `export const f${index} = () => 1;`,
    );
    expect(longFunctions('probe.ts', many.join('\n'), LIMIT)).toEqual([]);
    expect(
      longFunctions(
        'probe.ts',
        `// ${'x\n// '.repeat(400)}\nexport const f = () => 1;`,
        LIMIT,
      ),
    ).toEqual([]);
  });
});
