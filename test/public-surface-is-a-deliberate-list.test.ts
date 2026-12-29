import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  isClassDeclaration,
  isEnumDeclaration,
  isExportAssignment,
  isExportDeclaration,
  isFunctionDeclaration,
  isInterfaceDeclaration,
  isNamedExports,
  isTypeAliasDeclaration,
  isVariableStatement,
  type ModifierLike,
  type NodeArray,
  type SourceFile,
  SyntaxKind,
} from 'typescript/ast';
import { moduleSpecifiers } from '../packages/sdk/src/module-specifiers.ts';
import { repositoryRoot, scanFixture, scanRepository } from './fixtures/syntax-scan.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';
import {
  CORE_ROOT,
  CORE_SUBPATHS,
  type PublicList,
  QUALITY_ROOT,
  QUALITY_SUBPATHS,
  RUNTIME_ROOT,
} from './public-export-lists.ts';
import { RELEASE_ROOT, RELEASE_SUBPATHS } from './public-export-lists-release.ts';

const temp = temporaryRoots();

/*
 * A name that enters a package root or leaves it is a decision with a reason, not a side effect
 * of an edit to `index.ts`. The lists in `test/public-export-lists.ts` are that decision written
 * down: this test reads all four main entries and the owning package's export map,
 * expose through `exports`, and refuses any difference from the lists, in either direction.
 *
 * Each name is also asked whether anything uses it. A user is a file outside the package's own
 * `src`: a module of another family of the package, or a script, that imports the entry (by the
 * package's name, by the path of the entry file, or by the module the entry takes the name from), a template, or a README that documents it. A name with a user is listed as `null`; a name without one carries a
 * one-line reason, and a reason on a name that has a user is refused, so a list cannot say both.
 * The reasons are shared sentences, not a per-name argument: what they record is that the
 * consumers of a published package are not all visible from this repository, which is why a name
 * nothing here uses is not deleted on the strength of this repository alone.
 */

type Problem = string;

const isExported = (modifiers: NodeArray<ModifierLike> | undefined) =>
  modifiers?.some((entry) => entry.kind === SyntaxKind.ExportKeyword) ?? false;

/** Names a module exports, and the forms that hide names from a reader of the list. */
function exportedNames(sourceFile: SourceFile): {
  names: string[];
  opaque: string[];
} {
  const names: string[] = [];
  const opaque: string[] = [];
  for (const statement of sourceFile.statements) {
    if (isExportDeclaration(statement)) {
      const from = statement.moduleSpecifier?.getText(sourceFile) ?? '';
      if (statement.exportClause && isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements)
          names.push(element.name.text);
      else if (statement.exportClause)
        opaque.push(
          `export * as ${statement.exportClause.name.getText(sourceFile)} from ${from}`,
        );
      else opaque.push(`export * from ${from}`);
    } else if (isExportAssignment(statement)) names.push('default');
    else if (isVariableStatement(statement)) {
      if (isExported(statement.modifiers))
        for (const declaration of statement.declarationList.declarations)
          names.push(declaration.name.getText(sourceFile));
    } else if (
      isFunctionDeclaration(statement) ||
      isClassDeclaration(statement) ||
      isInterfaceDeclaration(statement) ||
      isTypeAliasDeclaration(statement) ||
      isEnumDeclaration(statement)
    ) {
      if (isExported(statement.modifiers) && statement.name)
        names.push(statement.name.getText(sourceFile));
    }
  }
  return { names: [...new Set(names)].sort(), opaque };
}

/**
 * What is wrong between what a package exposes and its list. `used` answers whether anything in
 * this repository outside the package uses a name.
 */
function inspectList(
  exposed: readonly string[],
  committed: PublicList,
  used: (name: string) => boolean,
): Problem[] {
  const problems: Problem[] = [];
  const exposedSet = new Set(exposed);
  for (const name of exposed)
    if (!(name in committed))
      problems.push(
        `${name} is exposed and not in the list: add it, with a reason when nothing uses it`,
      );
  for (const [name, reason] of Object.entries(committed)) {
    if (!exposedSet.has(name)) {
      problems.push(
        `${name} is in the list and not exposed: remove it, as the deliberate change it is`,
      );
      continue;
    }
    if (reason === null) {
      if (!used(name))
        problems.push(
          `${name} has no user in this repository and no reason: write the reason in the list`,
        );
    } else if (reason.trim() === '' || reason.includes('\n'))
      problems.push(`${name} must carry a one-line reason`);
    else if (used(name))
      problems.push(`${name} has a reason and a user: its entry should be null`);
  }
  return problems;
}

/** The files whose mention of a name counts as a user, read once. */
async function userFiles(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const area of [
    'packages/sdk/src/**/*.ts',
    'packages/sdk/release/src/**/*.ts',
    'packages/sdk/quality/src/**/*.ts',
    'scripts/**/*.ts',
    'packages/sdk/release/templates/**/*',
    'README.md',
    'packages/*/README.md',
    'packages/sdk/release/README.md',
    'packages/sdk/quality/README.md',
  ])
    for await (const relative of new Bun.Glob(area).scan({
      cwd: repositoryRoot,
      onlyFiles: true,
    })) {
      if (relative.includes('node_modules')) continue;
      files.set(relative, await readFile(path.join(repositoryRoot, relative), 'utf8'));
    }
  return files;
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/gu;

function sourceDirectory(domain: string): string {
  return domain === 'core'
    ? 'packages/sdk/src/'
    : `packages/sdk/${domain === 'runtime' ? 'release' : domain}/src/`;
}

function publicSpecifier(domain: string): string {
  return `stitchdevkit${domain === 'core' ? '' : `/${domain}`}`;
}

/**
 * Whether the text imports `specifier`: it stands as a quoted string in code or as a code span in
 * prose. The root specifier is the product's own name, which also names the project, the
 * directories of a node and the vendor directory of a consumer, so the bare word proves nothing.
 */
function mentionsSpecifier(text: string, specifier: string): boolean {
  for (let at = text.indexOf(specifier); at !== -1; at = text.indexOf(specifier, at + 1))
    if (
      /["'`]/u.test(text[at - 1] ?? '') &&
      !/[\w/-]/u.test(text[at + specifier.length] ?? '')
    )
      return true;
  return false;
}

/** The files a source file imports by relative path, resolved once per file text. */
const relativeTargets = new Map<string, { text: string; targets: Set<string> }>();
function relativeImportTargets(relative: string, text: string): Set<string> {
  const known = relativeTargets.get(relative);
  if (known?.text === text) return known.targets;
  const absolute = path.join(repositoryRoot, relative);
  const targets = new Set(
    moduleSpecifiers(absolute, text)
      .filter((edge) => edge.value.startsWith('.'))
      .map((edge) => path.resolve(path.dirname(absolute), edge.value)),
  );
  relativeTargets.set(relative, { text, targets });
  return targets;
}

/**
 * Whether a source file imports an entry of the package: by the package's name, or by the path of
 * the entry file when the file belongs to another family of the same package.
 */
function importsEntry(
  relative: string,
  text: string,
  specifier: string,
  entryFile: string,
): boolean {
  if (mentionsSpecifier(text, specifier)) return true;
  if (!relative.endsWith('.ts')) return false;
  return relativeImportTargets(relative, text).has(path.join(repositoryRoot, entryFile));
}

/** One place a public name can be imported from inside the repository: the module and the name there. */
interface NamedAt {
  file: string;
  name: string;
}

/**
 * Where the names of an entry come from: for each, every module on the way from the entry to its
 * declaration. A module of another family names the declaring one, not the entry.
 */
async function declaringModules(
  entryFile: string,
  readSource: (file: string) => Promise<string | null> = (file) =>
    readFile(path.join(repositoryRoot, file), 'utf8').catch(() => null),
): Promise<Map<string, NamedAt[]>> {
  const read = new Map<string, Map<string, NamedAt[]>>();
  async function namesOf(file: string): Promise<Map<string, NamedAt[]>> {
    const known = read.get(file);
    if (known) return known;
    const names = new Map<string, NamedAt[]>();
    read.set(file, names);
    const source = await readSource(file);
    for (const [, list = '', from = ''] of (source ?? '').matchAll(REEXPORT)) {
      const target = path.posix.join(path.posix.dirname(file), from);
      const further = await namesOf(target);
      for (const written of list.replaceAll(COMMENT, '').split(',')) {
        const [name = '', exported = name] = written
          .trim()
          .replace(/^type /u, '')
          .split(/ as /u);
        if (name)
          names.set(exported, [{ file: target, name }, ...(further.get(name) ?? [])]);
      }
    }
    return names;
  }
  return namesOf(entryFile);
}
const REEXPORT = /export (?:type )?\{([^}]*)\} from '(\.[^']+)';/gu;
const COMMENT = /\/\*[\s\S]*?\*\/|\/\/.*$/gmu;

function usedName(
  pkg: string,
  entryFile: string,
  files: ReadonlyMap<string, string>,
  declaredAt: ReadonlyMap<string, readonly NamedAt[]> = new Map(),
) {
  const tokens = new Map<string, Set<string>>();
  for (const [relative, text] of files)
    if (!relative.startsWith(sourceDirectory(pkg)))
      tokens.set(relative, new Set(text.match(IDENTIFIER) ?? []));
  const importsDeclaration = (relative: string, found: Set<string>, name: string) =>
    relative.endsWith('.ts') &&
    (declaredAt.get(name) ?? []).some(
      (at) =>
        found.has(at.name) &&
        relativeImportTargets(relative, files.get(relative) ?? '').has(
          path.join(repositoryRoot, at.file),
        ),
    );
  return (name: string) => {
    for (const [relative, found] of tokens) {
      if (importsDeclaration(relative, found, name)) return true;
      if (!found.has(name)) continue;
      /* A source file counts only when it imports the package: the same word can be a local name. */
      if (
        relative.endsWith('.ts') &&
        !importsEntry(
          relative,
          files.get(relative) ?? '',
          publicSpecifier(pkg),
          entryFile,
        )
      )
        continue;
      return true;
    }
    return false;
  };
}

function usedSubpath(
  pkg: string,
  files: ReadonlyMap<string, string>,
  targets: ReadonlyMap<string, string>,
) {
  return (key: string) => {
    const specifier = `${publicSpecifier(pkg)}/${key.slice(2)}`;
    const target = targets.get(key);
    for (const [relative, text] of files) {
      if (relative.startsWith(sourceDirectory(pkg))) continue;
      if (
        target === undefined
          ? mentionsSpecifier(text, specifier)
          : importsEntry(relative, text, specifier, target)
      )
        return true;
    }
    return false;
  };
}

async function rootNames(relative: string): Promise<ReturnType<typeof exportedNames>> {
  let found: ReturnType<typeof exportedNames> = { names: [], opaque: [] };
  await scanRepository((file) => file === relative, {
    inspect: (_file, sourceFile) => {
      found = exportedNames(sourceFile);
      return [];
    },
  });
  return found;
}

/** The export keys of one group, each with the repository path of the file it exposes. */
async function exportKeys(pkg: string): Promise<Map<string, string>> {
  const manifest: { exports: Record<string, unknown> } = JSON.parse(
    await readFile(path.join(repositoryRoot, 'packages/sdk/package.json'), 'utf8'),
  );
  const keys = Object.keys(manifest.exports).filter((key) => key !== '.');
  const group =
    pkg === 'core'
      ? keys.filter(
          (key) => !key.startsWith('./release/') && !key.startsWith('./quality/'),
        )
      : keys.filter((key) => key.startsWith(`./${pkg}/`));
  return new Map(
    group.map((key) => {
      const target = manifest.exports[key];
      return [
        pkg === 'core' ? key : `./${key.slice(pkg.length + 3)}`,
        typeof target === 'string' ? path.join('packages/sdk', target) : '',
      ];
    }),
  );
}

const files = await userFiles();

const ROOTS: Array<[string, string, PublicList, number]> = [
  ['core', 'packages/sdk/src/index.ts', CORE_ROOT, 100],
  ['release', 'packages/sdk/release/src/index.ts', RELEASE_ROOT, 100],
  ['runtime', 'packages/sdk/release/src/runtime.ts', RUNTIME_ROOT, 10],
  ['quality', 'packages/sdk/quality/src/verdict.ts', QUALITY_ROOT, 1],
];
const SUBPATHS: Array<[string, PublicList]> = [
  ['core', CORE_SUBPATHS],
  ['release', RELEASE_SUBPATHS],
  ['quality', QUALITY_SUBPATHS],
];

describe('the public names of the package are a deliberate list', () => {
  test('the scan reads the packages, the scripts, the templates and the READMEs', () => {
    expect(files.size).toBeGreaterThan(300);
    for (const prefix of [
      'packages/sdk/src/',
      'packages/sdk/release/src/',
      'packages/sdk/quality/src/',
      'scripts/',
      'packages/sdk/release/templates/',
    ])
      expect([...files.keys()].some((file) => file.startsWith(prefix))).toBe(true);
    expect(files.has('README.md')).toBe(true);
  });

  for (const [pkg, source, committed, minimum] of ROOTS)
    test(`${publicSpecifier(pkg)} exports exactly the listed names, each used or explained`, async () => {
      const { names, opaque } = await rootNames(source);
      /* A star re-export would hide names from this list; the root writes every name it exports. */
      expect(opaque).toEqual([]);
      expect(names.length).toBeGreaterThan(minimum);
      const declaredAt = await declaringModules(source);
      expect(
        inspectList(names, committed, usedName(pkg, source, files, declaredAt)),
      ).toEqual([]);
    }, 60_000);

  for (const [pkg, committed] of SUBPATHS)
    test(`the ${pkg} export group lists every subpath, each used or explained`, async () => {
      const targets = await exportKeys(pkg);
      const keys = [...targets.keys()];
      expect(keys.length).toBeGreaterThan(4);
      expect(inspectList(keys, committed, usedSubpath(pkg, files, targets))).toEqual([]);
    });

  test('positive control: every way a list and a package can disagree is reported', () => {
    const problems = inspectList(
      [
        'used',
        'explained',
        'unexplained',
        'unlisted',
        'usedAndExplained',
        'twoLines',
        'blank',
      ],
      {
        used: null,
        explained: 'a reason',
        unexplained: null,
        usedAndExplained: 'a reason',
        twoLines: 'first\nsecond',
        blank: ' ',
        removed: null,
      },
      (name) => name.startsWith('used'),
    );
    expect(problems).toEqual([
      'unlisted is exposed and not in the list: add it, with a reason when nothing uses it',
      'unexplained has no user in this repository and no reason: write the reason in the list',
      'usedAndExplained has a reason and a user: its entry should be null',
      'twoLines must carry a one-line reason',
      'blank must carry a one-line reason',
      'removed is in the list and not exposed: remove it, as the deliberate change it is',
    ]);
  });

  test('negative control: a list that matches, with every name used or explained, has no problem', () => {
    expect(
      inspectList(
        ['a', 'b'],
        { a: null, b: 'consumers outside this repository are not visible' },
        (name) => name === 'a',
      ),
    ).toEqual([]);
    expect(inspectList([], {}, () => false)).toEqual([]);
  });

  test('the names of a root are read in every form an export is written', async () => {
    const root = await temp('public-surface-names-');
    const names: ReturnType<typeof exportedNames>[] = [];
    await scanFixture(
      root,
      [
        "export { a, type B, c as d } from './x';",
        "export type { E } from './y';",
        'export const f = 1, g = 2;',
        'export function h() {}',
        'export class I {}',
        'export type J = string;',
        'export interface K {}',
        'export default 1;',
        'const hidden = 1;',
        "export * from './z';",
        "export * as ns from './w';",
      ].join('\n'),
      {
        inspect: (_file, sourceFile) => {
          names.push(exportedNames(sourceFile));
          return [];
        },
      },
    );
    expect(names).toEqual([
      {
        names: ['B', 'E', 'I', 'J', 'K', 'a', 'd', 'default', 'f', 'g', 'h'],
        opaque: ["export * from './z'", "export * as ns from './w'"],
      },
    ]);
  });

  test('a subpath counts as used only when the whole specifier is written', () => {
    const sources = new Map([
      ['scripts/a.ts', "import { x } from 'stitchdevkit/release/read-only/contracts';"],
      ['scripts/b.ts', "import { y } from 'stitchdevkit/release/runtime-extra';"],
      ['packages/sdk/release/src/c.ts', "import 'stitchdevkit/release/own';"],
    ]);
    const used = usedSubpath('release', sources, new Map());
    expect(used('./read-only/contracts')).toBe(true);
    expect(used('./read-only/contract')).toBe(false);
    expect(used('./runtime')).toBe(false);
    expect(used('./own')).toBe(false);
  });

  test('a name counts as used only in a file that imports its package, and never in the package itself', () => {
    const sources = new Map([
      ['scripts/a.ts', "import { shared } from 'stitchdevkit';\nshared();"],
      ['scripts/b.ts', 'const local = 1;\nlocal;'],
      ['README.md', 'Call `documented` from the root.'],
      ['packages/sdk/src/own.ts', 'export const ownName = 1;'],
    ]);
    const used = usedName('core', 'packages/sdk/src/index.ts', sources);
    expect(used('shared')).toBe(true);
    expect(used('local')).toBe(false);
    expect(used('documented')).toBe(true);
    expect(used('ownName')).toBe(false);
    const releaseUsers = usedName(
      'release',
      'packages/sdk/release/src/index.ts',
      new Map([
        ['scripts/leaf.ts', "import { leafOnly } from 'stitchdevkit/release/adapters';"],
        ['scripts/main.ts', "import { mainOnly } from 'stitchdevkit/release';"],
        ['scripts/runtime.ts', "import { runtimeOnly } from 'stitchdevkit/runtime';"],
        [
          'packages/sdk/release/src/self.ts',
          "import { selfOnly } from 'stitchdevkit/release';",
        ],
      ]),
    );
    expect(releaseUsers('mainOnly')).toBe(true);
    expect(releaseUsers('leafOnly')).toBe(false);
    expect(releaseUsers('runtimeOnly')).toBe(false);
    expect(releaseUsers('selfOnly')).toBe(false);
  });

  test('a module of another family that imports the declaring module is a user of the public name', async () => {
    const entry = 'packages/sdk/src/index.ts';
    const tree: Record<string, string> = {
      [entry]:
        "export { declared, inner as renamed } from './middle.ts';\nexport type { /* why */ Shape } from './shape.ts';",
      'packages/sdk/src/middle.ts': "export { declared } from './deep.ts';",
    };
    const declaredAt = await declaringModules(entry, async (file) => tree[file] ?? null);
    const usedBy = (text: string, file = 'packages/sdk/release/src/engine/stage.ts') =>
      usedName('core', entry, new Map([[file, text]]), declaredAt);
    const deep = usedBy("import { declared } from '../../../src/deep.ts';\ndeclared();");
    expect(deep('declared')).toBe(true);
    expect(deep('renamed')).toBe(false);
    const middle = usedBy("import { inner } from '../../../src/middle.ts';\ninner();");
    expect(middle('renamed')).toBe(true);
    expect(middle('declared')).toBe(false);
    /* The same word from another module, and the package's own use of it. */
    expect(usedBy("import { Shape } from './shape.ts';")('Shape')).toBe(false);
    expect(
      usedBy(
        "import { declared } from './deep.ts';",
        'packages/sdk/src/own.ts',
      )('declared'),
    ).toBe(false);
  });

  test('a module of another family that imports the entry file by path is a user, as one that imports it by name', () => {
    const entry = 'packages/sdk/src/index.ts';
    const sources = new Map([
      [
        'packages/sdk/release/src/engine/stage.ts',
        "import { byPath } from '../../../src/index.ts';\nbyPath();",
      ],
      [
        'packages/sdk/release/src/other.ts',
        "import { elsewhere } from '../../src/not-the-entry.ts';\nelsewhere();",
      ],
      ['packages/sdk/src/inside.ts', "import { insider } from './index.ts';\ninsider();"],
    ]);
    const used = usedName('core', entry, sources);
    expect(used('byPath')).toBe(true);
    expect(used('elsewhere')).toBe(false);
    expect(used('insider')).toBe(false);
    const subpath = usedSubpath(
      'core',
      new Map([
        [
          'packages/sdk/release/src/engine/stage.ts',
          "import { wire } from '../../../src/wire-primitives.ts';",
        ],
      ]),
      new Map([['./wire-primitives', 'packages/sdk/src/wire-primitives.ts']]),
    );
    expect(subpath('./wire-primitives')).toBe(true);
    expect(subpath('./semantic-version')).toBe(false);
  });
});

test('the product word is a specifier only when it is quoted, and only up to its own end', () => {
  const root = 'stitchdevkit';
  expect(mentionsSpecifier('the project stitchdevkit owns /etc/stitchdevkit', root)).toBe(
    false,
  );
  expect(mentionsSpecifier('vendor/stitchdevkit and devkit-quality', root)).toBe(false);
  expect(mentionsSpecifier("import { x } from 'stitchdevkit';", root)).toBe(true);
  expect(mentionsSpecifier('see `stitchdevkit/release`', 'stitchdevkit/release')).toBe(
    true,
  );
  // The root specifier does not claim an import of one of its subpaths.
  expect(mentionsSpecifier("from 'stitchdevkit/release'", root)).toBe(false);
});
