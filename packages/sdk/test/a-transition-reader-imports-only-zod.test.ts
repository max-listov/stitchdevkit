import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { moduleSpecifiers } from '../src/module-specifiers.ts';

const PackageSchema = z.object({
  exports: z.record(z.string(), z.string()),
  dependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
  peerDependenciesMeta: z
    .record(z.string(), z.object({ optional: z.boolean().optional() }))
    .optional(),
});

async function manifest(name: string) {
  return PackageSchema.parse(
    JSON.parse(
      await readFile(path.join(import.meta.dir, '../..', name, 'package.json'), 'utf8'),
    ),
  );
}

/** Every specifier the module imports, relative ones followed through the package. */
async function importGraph(
  entry: string,
): Promise<{ external: Set<string>; files: Set<string> }> {
  const external = new Set<string>();
  const files = new Set<string>();
  const visit = async (file: string): Promise<void> => {
    if (files.has(file)) return;
    files.add(file);
    for (const { value: specifier, typeOnly } of moduleSpecifiers(
      file,
      await readFile(file, 'utf8'),
    )) {
      if (typeOnly) continue;
      if (specifier.startsWith('.')) {
        // The runtime's own resolver reads the specifier, so a spelling it accepts is followed.
        await visit(Bun.resolveSync(specifier, path.dirname(file)));
      } else external.add(specifier);
    }
  };
  await visit(entry);
  return { external, files };
}

const tempRoot = temporaryRoots();

/**
 * The transition import graph requires only Zod, which the package takes from the application as a
 * peer. The installation separately includes the package's declared dependencies without adding them
 * to the reader graph.
 */
describe('a transition reader imports only zod', () => {
  /*
   * The card and the journal are read by applications on any version of any framework, and the
   * card by a browser: both graphs are the package's own files and Zod. The bundle is built by a
   * separate process, as every build a test needs is.
   */
  test('the release transition, card and journal entry imports only zod and bundles for a browser', async () => {
    const sdk = await manifest('sdk');
    expect(sdk.exports['./release-transition']).toBe('./src/release-transition-entry.ts');
    const { external, files } = await importGraph(
      path.join(import.meta.dir, '../src/release-transition-entry.ts'),
    );
    expect(external).toEqual(new Set(['zod']));
    expect(files.size).toBeGreaterThan(8);
    const root = await tempRoot('devkit-card-bundle-');
    const built = await runProcess(
      [
        process.execPath,
        'build',
        path.join(import.meta.dir, '../src/release-transition-entry.ts'),
        '--target=browser',
        '--external=zod',
        `--outfile=${path.join(root, 'card.js')}`,
      ],
      root,
    );
    expect(built.exitCode, built.stderr).toBe(0);
    expect(
      new Set(
        new Bun.Transpiler({ loader: 'js' })
          .scanImports(await readFile(path.join(root, 'card.js'), 'utf8'))
          .map((item) => item.path),
      ),
    ).toEqual(new Set(['zod']));
  });

  test('the schema graph stays isolated from the declared installation dependencies', async () => {
    const sdk = await manifest('sdk');
    expect(sdk.exports['./release-transition']).toBe('./src/release-transition-entry.ts');
    expect(Object.keys(sdk.peerDependencies ?? {}).sort()).toEqual([
      '@biomejs/biome',
      'zod',
    ]);
    expect(sdk.peerDependenciesMeta?.['@biomejs/biome']?.optional).toBeTrue();
    expect(sdk.dependencies?.stitchkit).toMatch(/^\d+\.\d+\.\d+$/);
    const { external: graph, files } = await importGraph(
      path.join(import.meta.dir, '../src/release-transition-entry.ts'),
    );
    // A walk that stopped at the entry would see no imports and agree with anything.
    expect(files.size).toBeGreaterThan(1);
    expect(graph).toEqual(new Set(['zod']));
    for (const dependency of ['stitchkit', 'ky'])
      expect(graph.has(dependency)).toBeFalse();

    /* Negative control: importing the engine is a different graph from the neutral schema. */
    expect(sdk.exports['./release']).toBe('./release/src/index.ts');
    expect(sdk.exports['./release/transition']).toBeUndefined();
    expect(Object.keys(sdk.peerDependencies ?? {})).not.toContain('stitchkit');
  });

  /*
   * A product runtime sets exact modes without installing the release machinery: the fs
   * subpath graph is Node's own modules and nothing else.
   */
  test('the fs helpers import only node modules', async () => {
    const sdk = await manifest('sdk');
    expect(sdk.exports['./fs']).toBe('./src/fs-entry.ts');
    const { external } = await importGraph(
      path.join(import.meta.dir, '../src/fs-entry.ts'),
    );
    expect([...external].every((specifier) => specifier.startsWith('node:'))).toBe(true);
  });

  /*
   * The graph is read from the syntax tree and resolved like the runtime resolves it, so it is
   * held to a graph it can be shown: a relative module is followed whichever spelling the
   * runtime accepts, the specifiers it holds are external, and a module nothing imports is not read.
   */
  test('the walk follows relative imports and reports what is external, and only that', async () => {
    const root = await tempRoot('devkit-import-graph-');
    await writeFile(
      path.join(root, 'entry.ts'),
      "import { z } from 'zod';\nimport { inner } from './inner.ts';\nimport { other } from './other.js';\n",
    );
    await writeFile(
      path.join(root, 'inner.ts'),
      "import { x } from 'stitchkit';\nimport type { Erased } from 'type-only-package';\n",
    );
    await writeFile(path.join(root, 'other.ts'), "import { w } from 'ky';\n");
    await writeFile(path.join(root, 'unreached.ts'), "import { y } from 'left-pad';\n");
    const entry = await importGraph(path.join(root, 'entry.ts'));
    expect(entry.external).toEqual(new Set(['zod', 'stitchkit', 'ky']));
    expect(entry.files.size).toBe(3);
    await writeFile(path.join(root, 'alone.ts'), 'export const value = 1;\n');
    const alone = await importGraph(path.join(root, 'alone.ts'));
    expect(alone.external).toEqual(new Set());
    expect(alone.files.size).toBe(1);
  });
});
