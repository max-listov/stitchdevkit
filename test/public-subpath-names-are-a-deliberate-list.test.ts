import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { loadOnDemand } from '../packages/sdk/src/load-on-demand.ts';
import {
  exposedNames,
  inspectNames,
  type SubpathNames,
} from './fixtures/public-names.ts';
import {
  NOT_PRODUCTION,
  PACKAGE_SOURCE_DIRECTORIES,
  packageEntries,
  readFiles,
  typescriptFilesUnder,
} from './fixtures/source-syntax.ts';
import { CORE_SUBPATH_NAMES } from './public-export-lists-names.ts';
import { QUALITY_SUBPATH_NAMES } from './public-export-lists-names-quality.ts';
import { RELEASE_SUBPATH_NAMES } from './public-export-lists-names-release.ts';

/*
 * `public-surface-is-a-deliberate-list.test.ts` lists the names of the four roots. A subpath of the
 * package is a public entry too: about sixty modules expose the contracts consumers import, and a
 * name added to one of them was public the moment it was exported, with no list to change. The
 * lists in `test/public-export-lists-names*.ts` hold the names of each subpath, and this test reads
 * the entry file of every subpath, follows its `export *`, and refuses any difference from the
 * list in either direction, so a name becomes public or stops being public in the commit that
 * edits a list.
 */

/** The names of every module subpath, by export key. */
const SUBPATH_NAMES: SubpathNames = {
  ...CORE_SUBPATH_NAMES,
  ...RELEASE_SUBPATH_NAMES,
  ...QUALITY_SUBPATH_NAMES,
};
const ROOT_KEYS = new Set(['.', './release', './runtime', './quality']);

const sources = await readFiles(
  (await Promise.all(PACKAGE_SOURCE_DIRECTORIES.map(typescriptFilesUnder)))
    .flat()
    .filter((file) => !NOT_PRODUCTION.test(file)),
);

/** Every export key whose target is a module and that is not a root, with the file it names. */
async function moduleSubpaths(): Promise<Map<string, string>> {
  const { exports } = await packageEntries();
  return new Map(
    [...exports].filter(([key, target]) => !ROOT_KEYS.has(key) && target.endsWith('.ts')),
  );
}

describe('the names of every subpath are a deliberate list', () => {
  test('every module subpath has a list of names, and every list has a subpath', async () => {
    const subpaths = await moduleSubpaths();
    expect(subpaths.size).toBeGreaterThan(15);
    expect(subpaths.size).toBeLessThan(50);
    expect([...subpaths.keys()].sort()).toEqual(Object.keys(SUBPATH_NAMES).sort());
  });

  /*
   * Nothing inside the repository imports through a public list, so this is where the lists are
   * loaded as a consumer loads them: a cycle among their modules or a name that is gone at run time
   * shows here and not first in a project.
   */
  test('every subpath loads, and gives at run time only names of its list', async () => {
    const problems: string[] = [];
    let values = 0;
    for (const [key, target] of await moduleSubpaths()) {
      const listed = new Set<string>(SUBPATH_NAMES[key]);
      const file = path.resolve(import.meta.dir, '..', target);
      // load-on-demand: loading the entry the package's own export map names is what is tested.
      const loaded: object = await loadOnDemand(() => import(file));
      for (const name of Object.keys(loaded)) {
        values++;
        if (!listed.has(name))
          problems.push(`${key} gives ${name}, which is not in its list`);
      }
    }
    expect(problems).toEqual([]);
    expect(values).toBeGreaterThan(300);
  });

  test('every subpath exposes exactly the names its list holds', async () => {
    const problems: string[] = [];
    for (const [key, target] of await moduleSubpaths())
      for (const problem of inspectNames(
        exposedNames(target, sources),
        SUBPATH_NAMES[key] ?? [],
      ))
        problems.push(`${key}: ${problem}`);
    expect(problems).toEqual([]);
  });

  test('positive control: a name added to a subpath, one removed and one repeated are each reported', () => {
    const source = new Map([
      ['x/entry.ts', 'export const kept = 1;\nexport const added = 2;\n'],
    ]);
    expect(inspectNames(exposedNames('x/entry.ts', source), ['kept', 'gone'])).toEqual([
      'added is exposed and not in the list: add it, as the deliberate change it is',
      'gone is in the list and not exposed: remove it, as the deliberate change it is',
    ]);
    expect(inspectNames(['a'], ['a', 'a'])).toEqual(['the list names a name twice']);
  });

  test('negative control: a list that matches, in any form the names are exported, has no problem', () => {
    const source = new Map([
      [
        'x/entry.ts',
        [
          "export { a, type B, c as d } from './other.ts';",
          "export * from './star.ts';",
          "export * as ns from './star.ts';",
          'export const e = 1, f = 2;',
          'export function g() {}',
          'export type { H };',
          'export default 1;',
          'const hidden = 1;',
          '// export const commented = 1;',
        ].join('\n'),
      ],
      ['x/star.ts', "export const fromStar = 1;\nexport * from './entry.ts';\n"],
    ]);
    const exposed = exposedNames('x/entry.ts', source);
    expect(exposed).toEqual([
      'B',
      'H',
      'a',
      'd',
      'default',
      'e',
      'f',
      'fromStar',
      'g',
      'ns',
    ]);
    expect(inspectNames(exposed, [...exposed].reverse())).toEqual([]);
  });
});
