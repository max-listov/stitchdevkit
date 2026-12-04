import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  filesNamedByScripts,
  type ProductionGraph,
  reachedFiles,
  unusedExports,
} from './fixtures/production-graph.ts';
import {
  NOT_PRODUCTION,
  PACKAGE_SOURCE_DIRECTORIES,
  packageEntries,
  readFiles,
  repositoryRoot,
  typescriptFilesUnder,
} from './fixtures/source-syntax.ts';

/*
 * Coverage says a module was loaded by some test, which is not the same as being used: a module
 * that only tests import passes the coverage floor for as long as its tests are kept, so code
 * with no production consumer is never asked to leave. This guard asks the other question of every
 * source file of the three packages, and of every name they export: does something that runs
 * reach it?
 *
 * The answer is a breadth-first walk from what runs (the `exports`, `bin` and `entrypoints` of the
 * package, every script and template, the files a manifest script names) along real edges only
 * (`test/fixtures/production-graph.ts`): an import, and a string that is exactly the name of a file
 * of the package. A mention in a comment does not keep a file, a sentence in a message does not,
 * and neither does a file that only another unreached file imports, so a pair of modules that
 * import each other and nothing else is found.
 *
 * A file that is reached some other way is listed in `REACHED_BY_OTHER_MEANS` with the way, and a
 * listing that excuses nothing is refused.
 */

/**
 * A source file that only tests import, and why it stays. Each is a decision waiting for an owner
 * (a documented procedure with no entry point, a harness for rebuilding historical source), not a
 * habit: a name leaves this list when the file gets a consumer or is deleted.
 */
const REACHED_BY_OTHER_MEANS: Readonly<Record<string, string>> = {};

/**
 * An exported name that only tests take, and why it stays: `<file>#<name>`. Each is a seam a
 * harness must reach in order to state a fact once (production never calls it). Code with no
 * caller and no such seam is deleted, not listed here. A name leaves this list when production
 * takes it or the code is deleted, and a listing that excuses nothing is refused.
 */
const HELD_BY_TESTS: Readonly<Record<string, string>> = {
  'packages/sdk/release/src/engine/stages/supervisor-handoff.ts#refuseHostPm2Handoff':
    'test seam: a harness whose supervisors are doubles states once that the host PM2 is not the handoff to touch',
  'packages/sdk/release/src/release/capacity.ts#overrideReleaseCapacity':
    'test seam: a harness states the capacity retention reasons about instead of asking the disk',
  'packages/sdk/release/src/host-apps/pm2/inventory.ts#pm2DaemonState':
    'the socket probe by environment alone, which the daemon tests drive with real sockets; the read paths use probePm2DaemonSocket with a scope',
  'packages/sdk/release/src/engine/stages/sync.ts#syncSource':
    'test seam: the engine fixtures run the sync stage on its own to lay down a release source; production composes fetchReleaseSource itself',
  'packages/sdk/release/src/contract/adapters.ts#ReleaseComponentCommands':
    'test seam: a type the tests name for a typed fixture',
  'packages/sdk/release/src/contract/managed-application-runtime.ts#ManagedApplicationRuntimeShutdownStatus':
    'test seam: a type the tests name for a typed fixture',
  'packages/sdk/release/src/contract/runtime-manifest.ts#ProductionRuntimeManifestDeclaration':
    'test seam: a type the tests name for a typed fixture',
  'packages/sdk/release/src/contract/runtime-manifest.ts#RuntimeOperatorDeclaration':
    'test seam: a type the tests name for a typed fixture',
  'packages/sdk/src/package-artifact.ts#verifyReviewTreePackageArtifact':
    'test seam: the packed fixtures verify the review-tree candidate that buildPackageArtifact writes',
  'packages/sdk/release/src/node/run-place-acquire.ts#nodeRunHeadroomRefusal':
    'test seam: gate-stages-share-one-run verifies the empty-wrapper headroom skip directly',
};

const TEMPLATES = 'packages/sdk/release/templates';

async function productionGraph(): Promise<ProductionGraph> {
  const directories = [...PACKAGE_SOURCE_DIRECTORIES, 'scripts', TEMPLATES];
  const listed = (await Promise.all(directories.map(typescriptFilesUnder))).flat();
  /* An ambient declaration file has no importer by nature: the compiler reads it. */
  const files = await readFiles(
    listed.filter((file) => !NOT_PRODUCTION.test(file) && !file.endsWith('.d.ts')),
  );
  const entries = await packageEntries();
  const roots = new Set<string>([
    ...entries.exports.values(),
    ...entries.bin.values(),
    ...entries.entrypoints.values(),
    ...[...files.keys()].filter(
      (file) => file.startsWith('scripts/') || file.startsWith(`${TEMPLATES}/`),
    ),
  ]);
  const manifests: Array<[string, string]> = [
    ['package.json', ''],
    ['packages/sdk/package.json', 'packages/sdk'],
  ];
  for (const [manifest, directory] of manifests)
    for (const named of filesNamedByScripts(
      await readFile(path.join(repositoryRoot, manifest), 'utf8'),
      directory,
      files,
    ))
      roots.add(named);
  return { files, roots, exportsMap: entries.exports };
}

const graph = await productionGraph();
const inPackages = (file: string) => file.startsWith('packages/');
const inPackageSource = (file: string) =>
  PACKAGE_SOURCE_DIRECTORIES.some((directory) => file.startsWith(`${directory}/`));

/** A tree of the shape the guard reads, built from text: path -> source. */
function fixtureGraph(sources: Record<string, string>, roots: string[]): ProductionGraph {
  return {
    files: new Map(Object.entries(sources)),
    roots: new Set(roots),
    exportsMap: new Map([['.', 'packages/sdk/src/index.ts']]),
  };
}

describe('every source file has a production consumer', () => {
  test('a file of the packages is reached from something that runs, along real edges', () => {
    expect(graph.files.size).toBeGreaterThan(1000);
    expect(graph.roots.size).toBeGreaterThan(50);
    const reached = reachedFiles(graph);
    const orphans = [...graph.files.keys()].filter(
      (file) =>
        inPackages(file) &&
        !reached.has(file) &&
        REACHED_BY_OTHER_MEANS[file] === undefined,
    );
    expect(orphans).toEqual([]);
  });

  test('a file listed as reached by other means is still a source file nothing reaches', () => {
    const reached = reachedFiles(graph);
    for (const file of Object.keys(REACHED_BY_OTHER_MEANS)) {
      expect(graph.files.has(file)).toBe(true);
      expect(reached.has(file)).toBe(false);
    }
  });

  test('an exported name is taken by production code or used by its own module', () => {
    const unused = unusedExports(graph, inPackageSource, new Set(graph.roots));
    expect(
      unused.filter(
        (entry) => HELD_BY_TESTS[`${entry.file}#${entry.name}`] === undefined,
      ),
    ).toEqual([]);
  });

  test('a name listed as held by tests is still an export that nothing in production takes', () => {
    const unused = new Set(
      unusedExports(graph, inPackageSource, new Set(graph.roots)).map(
        (entry) => `${entry.file}#${entry.name}`,
      ),
    );
    expect(Object.keys(HELD_BY_TESTS).filter((key) => !unused.has(key))).toEqual([]);
  });

  test('positive control: a pair that only imports each other, a comment and a message do not keep a file', () => {
    const tree = fixtureGraph(
      {
        'packages/sdk/src/index.ts': [
          "import { live } from './live.ts';",
          '// the retired module lives in ./ghost.ts, see ./pair-a.ts',
          "export const message = 'run ./ghost.ts first';",
          'export { live };',
        ].join('\n'),
        'packages/sdk/src/live.ts': 'export const live = 1;\n',
        'packages/sdk/src/ghost.ts': 'export const ghost = 1;\n',
        'packages/sdk/src/pair-a.ts':
          "import { b } from './pair-b.ts';\nexport const a = b;\n",
        'packages/sdk/src/pair-b.ts':
          "import { a } from './pair-a.ts';\nexport const b = a;\n",
      },
      ['packages/sdk/src/index.ts'],
    );
    const reached = reachedFiles(tree);
    const orphans = [...tree.files.keys()].filter((file) => !reached.has(file));
    expect(orphans).toEqual([
      'packages/sdk/src/ghost.ts',
      'packages/sdk/src/pair-a.ts',
      'packages/sdk/src/pair-b.ts',
    ]);
  });

  test('negative control: an import chain, a dynamic import and a resource name each keep a file', () => {
    const tree = fixtureGraph(
      {
        'packages/sdk/src/index.ts': [
          "import { middle } from './middle.ts';",
          "export const lazy = () => import('./lazy.ts');",
          "export const cli = 'src/tool-cli.js';",
          "export const installed = 'node_modules/stitchdevkit/src/installed-cli.js';",
          'export { middle };',
        ].join('\n'),
        'packages/sdk/src/middle.ts':
          "import type { Leaf } from './leaf.ts';\nexport const middle: Leaf = 1;\n",
        'packages/sdk/src/leaf.ts': 'export type Leaf = number;\n',
        'packages/sdk/src/lazy.ts': 'export const lazy = 1;\n',
        'packages/sdk/src/tool-cli.ts': 'export const tool = 1;\n',
        'packages/sdk/src/installed-cli.ts': 'export const installed = 1;\n',
      },
      ['packages/sdk/src/index.ts'],
    );
    const reached = reachedFiles(tree);
    expect([...tree.files.keys()].filter((file) => !reached.has(file))).toEqual([]);
    expect(reached.get('packages/sdk/src/leaf.ts')).toEqual({
      kind: 'import',
      from: 'packages/sdk/src/middle.ts',
    });
    expect(reached.get('packages/sdk/src/tool-cli.ts')).toEqual({
      kind: 'resource',
      from: 'packages/sdk/src/index.ts',
    });
  });

  test('positive control: an export nothing takes is named, and one used in its own module or imported is not', () => {
    const tree = fixtureGraph(
      {
        'packages/sdk/src/index.ts':
          "import { taken } from './a.ts';\nexport const entry = taken;\n",
        'packages/sdk/src/a.ts': [
          'export const taken = 1;',
          'export const dead = 2;',
          'export const inside = 3;',
          'export function useInside() { return inside; }',
          'const renamed = 4;',
          'export { renamed as alias };',
          'export interface DeadShape { a: number }',
          '// export { dead } is imported by ./b.ts, says this comment',
        ].join('\n'),
        'packages/sdk/src/b.ts':
          "import * as everything from './c.ts';\nexport const b = everything;\n",
        'packages/sdk/src/c.ts': 'export const wholeModuleTaken = 1;\n',
      },
      ['packages/sdk/src/index.ts', 'packages/sdk/src/b.ts'],
    );
    expect(
      unusedExports(tree, () => true, new Set(['packages/sdk/src/index.ts'])),
    ).toEqual([
      { file: 'packages/sdk/src/a.ts', name: 'DeadShape' },
      { file: 'packages/sdk/src/a.ts', name: 'alias' },
      { file: 'packages/sdk/src/a.ts', name: 'dead' },
      { file: 'packages/sdk/src/a.ts', name: 'useInside' },
      { file: 'packages/sdk/src/b.ts', name: 'b' },
    ]);
  });

  test('the files a manifest script runs are roots', () => {
    const files = new Map([['packages/sdk/src/package-cli.ts', '']]);
    expect(
      filesNamedByScripts(
        JSON.stringify({
          scripts: { pack: 'bun src/package-cli.ts', other: 'tsc -p x.json' },
        }),
        'packages/sdk',
        files,
      ),
    ).toEqual(['packages/sdk/src/package-cli.ts']);
  });

  test('the schedules of test timings name no test file that is gone', async () => {
    const gone: string[] = [];
    for (const schedulePath of [
      'test/test-timings.json',
      'test/native-test-timings.json',
    ]) {
      const schedule: { files: Record<string, number> } = JSON.parse(
        await readFile(path.join(repositoryRoot, schedulePath), 'utf8'),
      );
      for (const file of Object.keys(schedule.files))
        if (!(await Bun.file(path.join(repositoryRoot, file)).exists())) gone.push(file);
    }
    expect(gone).toEqual([]);
  });
});
