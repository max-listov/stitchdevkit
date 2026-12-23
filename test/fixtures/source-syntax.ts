import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadOnDemand } from '../../packages/sdk/src/load-on-demand.ts';
import { TRANSIENT_FIXTURE_DIRECTORY } from './transient-fixtures.ts';

/*
 * The one way a guard test reads this repository's sources as syntax trees without opening a
 * TypeScript project: `oxc-parser`, the parser the package itself ships, parses a file in
 * milliseconds, so a guard may read every source file of the three packages. A guard that matches
 * text counts a comment and a string as a use and misses a shape written another way; a guard
 * that walks this tree asks what the code is.
 *
 * `oxc-parser` is a dependency of the package, not of the repository root, so it is resolved from
 * the package directory the way a module of the package would find it.
 */

export const repositoryRoot = path.resolve(import.meta.dir, '..', '..');

/** A node of the ESTree-shaped tree `oxc-parser` returns; its other fields are read by name. */
export interface AstNode {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [key: string]: unknown;
}

export function isNode(value: unknown): value is AstNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'type') === 'string' &&
    typeof Reflect.get(value, 'start') === 'number' &&
    typeof Reflect.get(value, 'end') === 'number'
  );
}

/** A child node held in `key`, or null when the field is absent or holds something else. */
export function child(node: AstNode, key: string): AstNode | null {
  const value = node[key];
  return isNode(value) ? value : null;
}

/** The child nodes held in the array `key`; none when the field is not an array of nodes. */
export function children(node: AstNode, key: string): AstNode[] {
  const value = node[key];
  return Array.isArray(value) ? value.filter(isNode) : [];
}

/** The string held in `key`, or null. */
export function stringField(node: AstNode, key: string): string | null {
  const value = node[key];
  return typeof value === 'string' ? value : null;
}

/** The text of a string literal node, or null when the node is anything else. */
export function stringValue(node: AstNode | null): string | null {
  if (node === null) return null;
  if (node.type === 'Literal') return stringField(node, 'value');
  if (node.type === 'TemplateLiteral' && children(node, 'expressions').length === 0) {
    const quasi = children(node, 'quasis')[0];
    const cooked = quasi ? Reflect.get(Object(quasi.value), 'cooked') : null;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
}

/** The source text of a regular expression literal, or null when the node is anything else. */
export function regexSource(node: AstNode): string | null {
  const pattern =
    node.type === 'Literal' ? Reflect.get(Object(node.regex), 'pattern') : null;
  return typeof pattern === 'string' ? pattern : null;
}

/** The identifier name of a node, or null when it is not an identifier. */
export function identifierName(node: AstNode | null): string | null {
  return node?.type === 'Identifier' ? stringField(node, 'name') : null;
}

/** Calls `visit` on `node` and every node under it, with the chain of nodes that contain it. */
export function walk(
  node: AstNode,
  visit: (node: AstNode, ancestors: readonly AstNode[]) => void,
  ancestors: readonly AstNode[] = [],
): void {
  const trail: AstNode[] = [...ancestors];
  const visitNode = (current: AstNode): void => {
    visit(current, trail);
    trail.push(current);
    for (const key in current) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      const value = current[key];
      if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
          const item = value[index];
          if (isNode(item)) visitNode(item);
        }
      } else if (isNode(value)) {
        visitNode(value);
      }
    }
    trail.pop();
  };
  visitNode(node);
}

interface ParseResult {
  program: AstNode;
  comments: AstNode[];
  errors: string[];
}

type Parse = (file: string, text: string) => ParseResult;

async function loadParser(): Promise<Parse> {
  const resolved = Bun.resolveSync(
    'oxc-parser',
    path.join(repositoryRoot, 'packages/sdk'),
  );
  const loaded: unknown = await loadOnDemand(() => import(resolved));
  const parseSync: unknown = Reflect.get(Object(loaded), 'parseSync');
  if (typeof parseSync !== 'function')
    throw new Error('oxc-parser does not export parseSync');
  return (file, text) => {
    const result: unknown = parseSync(file, text);
    const program = Reflect.get(Object(result), 'program');
    if (!isNode(program)) throw new Error(`oxc-parser returned no program for ${file}`);
    const comments = Reflect.get(Object(result), 'comments');
    const errors = Reflect.get(Object(result), 'errors');
    return {
      program,
      comments: Array.isArray(comments) ? comments.filter(isNode) : [],
      errors: Array.isArray(errors)
        ? errors.map((entry) => String(Reflect.get(Object(entry), 'message')))
        : [],
    };
  };
}

const parser = await loadParser();

/** The syntax tree of a TypeScript file; a file the parser cannot read is an error, not a gap. */
export function parseSource(file: string, text: string): AstNode {
  const result = parser(file, text);
  if (result.errors.length > 0)
    throw new Error(`${file} does not parse: ${result.errors[0]}`);
  return result.program;
}

/** The 1-based line a character offset falls on. */
export function lineAt(text: string, offset: number): number {
  let line = 1;
  for (
    let at = text.indexOf('\n');
    at !== -1 && at < offset;
    at = text.indexOf('\n', at + 1)
  )
    line += 1;
  return line;
}

/** The TypeScript files under a repository directory, repository-relative, in a stable order. */
export async function typescriptFilesUnder(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(path.join(repositoryRoot, directory), {
    withFileTypes: true,
  })) {
    const relative = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || TRANSIENT_FIXTURE_DIRECTORY.test(entry.name))
        continue;
      found.push(...(await typescriptFilesUnder(relative)));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) found.push(relative);
  }
  return found.sort();
}

/** The source directories of the three packages. */
export const PACKAGE_SOURCE_DIRECTORIES: readonly string[] = [
  'packages/sdk/src',
  'packages/sdk/release/src',
  'packages/sdk/quality/src',
];

/** A path that holds tests or their support, not production code. */
export const NOT_PRODUCTION =
  /(?:^|\/)(?:test|node_modules|\.tsbuildinfo)(?:\/|$)|\.test\.ts$/u;

/** Reads each repository-relative file into a map of its text. */
export async function readFiles(files: readonly string[]): Promise<Map<string, string>> {
  const texts = await Promise.all(
    files.map((file) => readFile(path.join(repositoryRoot, file), 'utf8')),
  );
  return new Map(
    files.map((file, index): [string, string] => [file, texts[index] ?? '']),
  );
}

/** The `exports`, `bin` and `entrypoints` of the package, with each target as a repository path. */
interface PackageEntries {
  /** export key -> repository path of its target (`.` for the root). */
  exports: Map<string, string>;
  bin: Map<string, string>;
  entrypoints: Map<string, string>;
}

export async function packageEntries(): Promise<PackageEntries> {
  const manifest: unknown = JSON.parse(
    await readFile(path.join(repositoryRoot, 'packages/sdk/package.json'), 'utf8'),
  );
  const section = (key: string): Map<string, string> => {
    const value = Reflect.get(Object(manifest), key);
    return new Map(
      Object.entries(Object(value))
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
        .map(([name, target]) => [name, path.posix.join('packages/sdk', target)]),
    );
  };
  return {
    exports: section('exports'),
    bin: section('bin'),
    entrypoints: section('entrypoints'),
  };
}
