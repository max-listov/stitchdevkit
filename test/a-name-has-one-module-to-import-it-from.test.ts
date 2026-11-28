import { expect, test } from 'bun:test';
import {
  child,
  children,
  identifierName,
  NOT_PRODUCTION,
  PACKAGE_SOURCE_DIRECTORIES,
  packageEntries,
  parseSource,
  readFiles,
  stringValue,
  typescriptFilesUnder,
} from './fixtures/source-syntax.ts';

/*
 * A module that imports a name and exports it again gives that name two places to be imported
 * from, and the second one is where an importer goes when it did not look for the first. Every
 * name is imported from the module that defines it. Only a file the package `exports` or `bin`
 * names may gather names, because a consumer imports through those paths and their contents are
 * the public surface. A file called `index.ts` is not one of them by its name: an internal barrel
 * "keeps every existing import path working", which is the second place.
 *
 * The shapes are read from the syntax tree: `export { … } from`, `export * from`, and an `export`
 * list or default of a name that the same file imports. A comment that shows one is not one.
 */

/**
 * A file outside the public entries that gathers names, and why it may. Two kinds are listed: an
 * internal barrel that stays until its importers are rewritten to the modules that define the
 * names, and a build entry that is not a barrel over this package's modules. A name leaves this
 * list when the file is gone or no longer gathers names, and a listing that excuses nothing is
 * refused.
 */
const EXCEPTIONS: Readonly<Record<string, string>> = {
  'packages/sdk/release/src/terminal-core.ts':
    'the build entry of an external package: the packer replaces it with the bundled core, so it gathers no name of this package',
};

/** The shape this guard refuses, as a finding for a file's text; none when the text is clean. */
function reexportsOfImports(file: string, text: string): string[] {
  const program = parseSource(file, text);
  const body = children(program, 'body');
  const imported = new Set<string>();
  for (const statement of body)
    if (statement.type === 'ImportDeclaration')
      for (const specifier of children(statement, 'specifiers'))
        imported.add(identifierName(child(specifier, 'local')) ?? '');
  const found: string[] = [];
  for (const statement of body) {
    if (statement.type === 'ExportAllDeclaration') found.push('export * from');
    else if (statement.type === 'ExportNamedDeclaration') {
      if (stringValue(child(statement, 'source')) !== null)
        found.push('export { … } from');
      else
        for (const specifier of children(statement, 'specifiers')) {
          const local = identifierName(child(specifier, 'local'));
          if (local !== null && imported.has(local)) found.push(local);
        }
    } else if (statement.type === 'ExportDefaultDeclaration') {
      const exported = identifierName(child(statement, 'declaration'));
      if (exported !== null && imported.has(exported)) found.push(`default ${exported}`);
    }
  }
  return found;
}

/** Each source file outside the public entries that gathers names, with what it gathers. */
function gatherers(
  texts: ReadonlyMap<string, string>,
  entries: ReadonlySet<string>,
): string[] {
  const offenders: string[] = [];
  for (const [file, text] of texts) {
    if (entries.has(file)) continue;
    const found = reexportsOfImports(file, text);
    if (found.length > 0) offenders.push(`${file}: ${found.join(', ')}`);
  }
  return offenders;
}

const sources = await readFiles(
  (await Promise.all(PACKAGE_SOURCE_DIRECTORIES.map(typescriptFilesUnder)))
    .flat()
    .filter((file) => !NOT_PRODUCTION.test(file)),
);
const entryFiles = await packageEntries();
const entries = new Set([...entryFiles.exports.values(), ...entryFiles.bin.values()]);

test('a file that is not a public entry does not export what it imports', () => {
  expect(sources.size).toBeGreaterThan(1000);
  const unexcused = gatherers(sources, entries).filter(
    (offender) => EXCEPTIONS[offender.slice(0, offender.indexOf(':'))] === undefined,
  );
  expect(unexcused).toEqual([]);
});

test('a listed exception is still a file that gathers names, and is not a public entry', () => {
  const gathering = new Set(
    gatherers(sources, entries).map((offender) =>
      offender.slice(0, offender.indexOf(':')),
    ),
  );
  for (const file of Object.keys(EXCEPTIONS)) {
    expect(sources.has(file)).toBe(true);
    expect(entries.has(file)).toBe(false);
    expect(gathering.has(file)).toBe(true);
  }
});

test('an index.ts that is not a public entry is judged like any other file', () => {
  const texts = new Map([
    ['pkg/inner/index.ts', "export { Name } from './name.ts';\n"],
    ['pkg/public/index.ts', "export { Name } from './name.ts';\n"],
  ]);
  expect(gatherers(texts, new Set(['pkg/public/index.ts']))).toEqual([
    'pkg/inner/index.ts: export { … } from',
  ]);
});

test('the detector names a re-export of an import in every spelling and passes a name the file defines', () => {
  expect(
    reexportsOfImports('a.ts', "import { A } from './a.ts';\nexport { A };\n"),
  ).toEqual(['A']);
  expect(
    reexportsOfImports(
      'a.ts',
      "import { A as Local } from './a.ts';\nexport { Local as B };\n",
    ),
  ).toEqual(['Local']);
  expect(
    reexportsOfImports('a.ts', "import * as ns from './a.ts';\nexport { ns };\n"),
  ).toEqual(['ns']);
  expect(reexportsOfImports('a.ts', "export { A } from './a.ts';\n")).toEqual([
    'export { … } from',
  ]);
  expect(reexportsOfImports('a.ts', "export type { A } from './a.ts';\n")).toEqual([
    'export { … } from',
  ]);
  expect(reexportsOfImports('a.ts', "export * from './a.ts';\n")).toEqual([
    'export * from',
  ]);
  expect(
    reexportsOfImports('a.ts', "import D from './a.ts';\nexport default D;\n"),
  ).toEqual(['default D']);
  expect(
    reexportsOfImports(
      'a.ts',
      [
        "import { A } from './a.ts';",
        'const B = A;',
        'export { B };',
        "// export { A } from './a.ts';",
        'export const message = "export * from \'./a.ts\'";',
      ].join('\n'),
    ),
  ).toEqual([]);
});
