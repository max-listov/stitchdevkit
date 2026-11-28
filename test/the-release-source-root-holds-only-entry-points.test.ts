import { describe, expect, test } from 'bun:test';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  child,
  children,
  identifierName,
  packageEntries,
  parseSource,
  readFiles,
  repositoryRoot,
  stringValue,
  walk,
} from './fixtures/source-syntax.ts';

/*
 * The root of `packages/sdk/release/src` holds the files something outside the source tree names:
 * a file `exports` or `bin` points at, a command's `source` in `node/commands/commands.ts`, a
 * resource another module resolves beside itself with `Bun.resolveSync('./x.js', import.meta.dir)`.
 * Everything else belongs to a directory named for what it is. The first layout was judged by a
 * single measure, no prefix shared by more than fifteen files, and it passed with 176 files in the
 * root; the next file written was put there again because the root had always been the place for
 * one.
 *
 * What the root may hold is read from the package, not listed here: a file added to `exports`
 * becomes legitimate by that line, and a file nobody names is refused where it lies.
 */

const RELEASE_SOURCE = 'packages/sdk/release/src';
const COMMANDS = `${RELEASE_SOURCE}/node/commands/commands.ts`;

/**
 * A root file that something names by its path although it is no entry of the package, and what.
 * A listing that names a file which is gone, or which the package names already, is refused.
 */
const NAMED_BY_PATH: Readonly<Record<string, string>> = {
  [`${RELEASE_SOURCE}/terminal-core.ts`]:
    'the build entry of an external package: the packer writes `release/src/terminal-core.js` and a declaration file beside it that reaches `../vendor/terminal-core` by a relative path',
};

/** The files directly in the root, as repository paths. */
async function rootFiles(): Promise<string[]> {
  const entries = await readdir(path.join(repositoryRoot, RELEASE_SOURCE), {
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => `${RELEASE_SOURCE}/${entry.name}`)
    .sort();
}

/** The root file a `release/src/<path>.js` command source or resource name stands for, if it is one. */
function rootFileNamed(sourceName: string): string | null {
  const relative = sourceName.replace(/^release\/src\//u, '');
  if (relative === sourceName || relative.includes('/')) return null;
  return `${RELEASE_SOURCE}/${relative.replace(/\.js$/u, '.ts')}`;
}

/** The root files the command table names as the program of a command. */
function commandSources(text: string): string[] {
  const named: string[] = [];
  walk(parseSource(COMMANDS, text), (node) => {
    const value = node.type === 'Literal' ? stringValue(node) : null;
    const file = value === null ? null : rootFileNamed(value);
    if (file !== null) named.push(file);
  });
  return named;
}

/** The files a module resolves beside itself with `Bun.resolveSync('./x.js', import.meta.dir)`. */
function resolvedBeside(file: string, text: string): string[] {
  const found: string[] = [];
  const directory = path.posix.dirname(file);
  walk(parseSource(file, text), (node) => {
    if (node.type !== 'CallExpression') return;
    const callee = child(node, 'callee');
    const property = callee === null ? null : identifierName(child(callee, 'property'));
    const object = callee === null ? null : identifierName(child(callee, 'object'));
    if (property !== 'resolveSync' || object !== 'Bun') return;
    const [name, base] = children(node, 'arguments');
    const sibling = name === undefined ? null : stringValue(name);
    if (sibling === null || !sibling.startsWith('./') || base === undefined) return;
    found.push(path.posix.join(directory, sibling.replace(/\.js$/u, '.ts')));
  });
  return found;
}

/** Every root file nothing names, given the root, the package entries and what else names a file. */
function strays(
  root: readonly string[],
  named: ReadonlySet<string>,
  byPath: Readonly<Record<string, string>>,
): string[] {
  return root.filter((file) => !named.has(file) && byPath[file] === undefined);
}

const root = await rootFiles();
const entries = await packageEntries();
const rootTexts = await readFiles(root.filter((file) => file.endsWith('.ts')));
const commandTexts = await readFiles([COMMANDS]);
const named = new Set<string>([
  ...entries.exports.values(),
  ...entries.bin.values(),
  ...entries.entrypoints.values(),
  ...commandSources(commandTexts.get(COMMANDS) ?? ''),
  ...[...rootTexts].flatMap(([file, text]) => resolvedBeside(file, text)),
]);

describe('the root of the release source holds only what is named from outside it', () => {
  test('every file in the root is a package entry, a command program or a resource named by path', () => {
    expect(root.length).toBeGreaterThan(5);
    expect(strays(root, named, NAMED_BY_PATH)).toEqual([]);
  });

  test('a file listed as named by path is still in the root and is no entry already', () => {
    for (const file of Object.keys(NAMED_BY_PATH)) {
      expect(root).toContain(file);
      expect(named.has(file)).toBe(false);
    }
  });

  test('the package entries in the root are found, so the rule is not vacuously true', () => {
    expect(named.has(`${RELEASE_SOURCE}/index.ts`)).toBe(true);
    expect(named.has(`${RELEASE_SOURCE}/runtime.ts`)).toBe(true);
    expect(named.has(`${RELEASE_SOURCE}/devkit-cli.ts`)).toBe(true);
  });

  test('negative control: a new module written into the root is named by nothing and is refused', () => {
    const written = [
      `${RELEASE_SOURCE}/index.ts`,
      `${RELEASE_SOURCE}/new-feature-contract.ts`,
    ];
    expect(strays(written, named, NAMED_BY_PATH)).toEqual([
      `${RELEASE_SOURCE}/new-feature-contract.ts`,
    ]);
  });

  test('positive control: an entry, a command program and a resolved sibling are not strays', () => {
    const commandsText = [
      "export const COMMANDS = [{ command: 'tool', source: 'release/src/tool-cli.js' }];",
      "export const NESTED = 'release/src/node/other-cli.js';",
    ].join('\n');
    const moduleText =
      "const file = Bun.resolveSync('./guardian.js', import.meta.dir);\n";
    const files = [
      `${RELEASE_SOURCE}/public.ts`,
      `${RELEASE_SOURCE}/tool-cli.ts`,
      `${RELEASE_SOURCE}/guardian.ts`,
      `${RELEASE_SOURCE}/stray.ts`,
    ];
    const entriesNamed = new Set([
      `${RELEASE_SOURCE}/public.ts`,
      ...commandSources(commandsText),
      ...resolvedBeside(`${RELEASE_SOURCE}/loader.ts`, moduleText),
    ]);
    expect(commandSources(commandsText)).toEqual([`${RELEASE_SOURCE}/tool-cli.ts`]);
    expect(strays(files, entriesNamed, {})).toEqual([`${RELEASE_SOURCE}/stray.ts`]);
  });

  test('a resolveSync of a file in another directory names a path outside the root', () => {
    const text = "Bun.resolveSync('./run/guard.js', import.meta.dir);\n";
    expect(resolvedBeside(`${RELEASE_SOURCE}/loader.ts`, text)).toEqual([
      `${RELEASE_SOURCE}/run/guard.ts`,
    ]);
  });
});
