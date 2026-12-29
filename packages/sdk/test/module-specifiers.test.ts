import { expect, test } from 'bun:test';
import { moduleSpecifiers } from '../src/module-specifiers.ts';

const edges = (source: string) =>
  moduleSpecifiers('probe.ts', source).map(({ value, start, end, typeOnly, dynamic }) => {
    /* The place is what a rewriter replaces: it is the literal, quotes included. */
    expect(source.slice(start + 1, end - 1)).toBe(value);
    return [value, typeOnly ? 'type' : 'value', dynamic ? 'dynamic' : 'static'].join(' ');
  });

/* Each file alone, so that a form the parser's own list leaves out is not read for its neighbour's sake. */
const FORMS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["import 'a';", ['a value static']],
  ["import {} from 'a';", ['a value static']],
  ["import x, { y } from 'a';", ['a value static']],
  ["import type { A } from 'a';", ['a type static']],
  ["import { type A } from 'a';", ['a value static']],
  ["import type from 'a';", ['a value static']],
  ["import type, { type B } from 'a';", ['a value static']],
  ["import type from from 'a';", ['a type static']],
  ["import /* note */ type { A } from 'a';", ['a type static']],
  ["export * from 'a';", ['a value static']],
  ["export * as a from 'a';", ['a value static']],
  ["export { a, b } from 'a';", ['a value static']],
  ["export type { A } from 'a';", ['a type static']],
  ["export type * from 'a';", ['a type static']],
  ["export {} from 'a';", ['a value static']],
  ["export type {} from 'a';", ['a type static']],
  ["import { a } from 'a'; export { a };", ['a value static']],
  [
    "import { a } from 'a'; import type { B } from 'b'; export { a, type B };",
    ['a value static', 'b type static'],
  ],
  ["await import('a');", ['a value dynamic']],
  ["type A = import('a').A;", ['a type static']],
  ["type A = typeof import('a');", ['a type static']],
  ["const a = require('a');", ['a value static']],
  ["import a = require('a');", ['a value static']],
  ["declare module 'm' { import { a } from 'a'; }", ['a value static']],
  ["declare module 'm' { export * from 'a'; }", ['a value static']],
  ["// import 'a';\nconst text = \"import 'b'\";", []],
];

test('every form a module names another in is an edge, whichever way the file is read', () => {
  for (const [source, expected] of FORMS)
    expect({ source, edges: edges(source) }).toEqual({ source, edges: [...expected] });
});

test('a file that does not parse is refused, not read as one without edges', () => {
  expect(() => moduleSpecifiers('probe.ts', "import { from 'a';")).toThrow(
    'Module syntax is invalid: probe.ts',
  );
});
