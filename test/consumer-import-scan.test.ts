import { expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { importsOf, scanConsumerImports } from '../scripts/consumer-import-scan.ts';
import { requireProcess, runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const root = temporaryRoots();

/*
 * The read that decides whether a public name or subpath may leave the package. A consumer's import of a
 * subpath was once missed by it because the pattern named a former package scope, and the subpath left.
 */
test('the imports of a subpath, a root, a type and a whole module are all found', () => {
  const found = importsOf(`
    import {
      NodeIdentityLineagePageSchema,
      type NodeIdentityTransition,
    } from 'stitchdevkit/release/read-only/lineage';
    import type { ReleaseProject as Project } from "stitchdevkit/release";
    export { canonicalDigest } from 'stitchdevkit';
    import * as quality from 'stitchdevkit/quality';
    import defaults from 'stitchdevkit/runtime';
    const later = await import('stitchdevkit/release/adapters');
    import 'stitchdevkit/quality/biome';
  `);
  expect(found.get('stitchdevkit/release/read-only/lineage')).toEqual(
    new Set(['NodeIdentityLineagePageSchema', 'NodeIdentityTransition']),
  );
  expect(found.get('stitchdevkit/release')).toEqual(new Set(['ReleaseProject']));
  expect(found.get('stitchdevkit')).toEqual(new Set(['canonicalDigest']));
  expect(found.get('stitchdevkit/quality')).toEqual(new Set(['*']));
  expect(found.get('stitchdevkit/runtime')).toEqual(new Set(['default']));
  expect(found.get('stitchdevkit/release/adapters')).toEqual(new Set(['*']));
  expect(found.get('stitchdevkit/quality/biome')).toEqual(new Set(['*']));
});

test('another package, and a package whose name only starts alike, are not found', () => {
  expect(
    importsOf(
      `import { x } from 'stitchdevkit-extras'; import { y } from '@other/stitchdevkit';`,
    ).size,
  ).toBe(0);
});

test('a checkout is read through its tracked files, and generated directories are not', async () => {
  const consumer = await root('import-scan-');
  await requireProcess(['git', 'init', '-q'], consumer);
  await mkdir(path.join(consumer, 'packages/hub/src'), { recursive: true });
  await mkdir(path.join(consumer, 'node_modules/dep'), { recursive: true });
  await writeFile(
    path.join(consumer, 'packages/hub/src/lineage.ts'),
    "import { NodeIdentityLineagePageSchema } from 'stitchdevkit/release/read-only/lineage';\n",
  );
  await writeFile(
    path.join(consumer, 'node_modules/dep/index.ts'),
    "import { Hidden } from 'stitchdevkit/hidden';\n",
  );
  await requireProcess(['git', 'add', '-f', '.'], consumer);
  const { files, imports } = await scanConsumerImports([consumer]);
  expect(files).toBe(1);
  expect([...imports.keys()]).toEqual(['stitchdevkit/release/read-only/lineage']);
  const scanned = await scanConsumerImports([consumer]);
  expect(scanned.references).toEqual([
    {
      root: consumer,
      file: 'packages/hub/src/lineage.ts',
      specifier: 'stitchdevkit/release/read-only/lineage',
      names: ['NodeIdentityLineagePageSchema'],
    },
  ]);
});

test('missing roots and damaged Git metadata cannot pass for a complete scan', async () => {
  const consumer = await root('import-scan-damaged-');
  await expect(scanConsumerImports([path.join(consumer, 'missing')])).rejects.toThrow();
  await requireProcess(['git', 'init', '-q'], consumer);
  await writeFile(
    path.join(consumer, 'index.ts'),
    "import { Hidden } from 'stitchdevkit/hidden';",
  );
  await writeFile(path.join(consumer, '.git/index'), 'broken index');
  await expect(scanConsumerImports([consumer])).rejects.toThrow(
    'consumer-import-scan-git-failed',
  );
});

test('unreadable tracked sources refuse the scan and removed sources are counted separately', async () => {
  const consumer = await root('import-scan-unreadable-');
  await requireProcess(['git', 'init', '-q'], consumer);
  const file = path.join(consumer, 'source.ts');
  await writeFile(file, "import { Value } from 'stitchdevkit';");
  await requireProcess(['git', 'add', 'source.ts'], consumer);
  await rm(file);
  const removed = await scanConsumerImports([consumer]);
  expect(removed.files).toBe(0);
  expect(removed.missingFiles).toEqual([file]);
  await mkdir(file);
  await expect(scanConsumerImports([consumer])).rejects.toThrow();
});

test('a directory outside Git is scanned with exact file provenance', async () => {
  const consumer = await root('import-scan-plain-');
  await writeFile(
    path.join(consumer, 'index.ts'),
    "import { Value } from 'stitchdevkit';",
  );
  const scanned = await scanConsumerImports([consumer]);
  expect(scanned.files).toBe(1);
  expect(scanned.references).toEqual([
    { root: consumer, file: 'index.ts', specifier: 'stitchdevkit', names: ['Value'] },
  ]);
});

test('the CLI names all three original lineage consumer files and their current root imports', async () => {
  const consumer = await root('import-scan-lineage-files-');
  const directory = 'packages/hub/src/releases';
  await mkdir(path.join(consumer, directory), { recursive: true });
  const files = ['identity-lineage.ts', 'registry.ts', 'identity-lineage.test.ts'];
  for (const name of files)
    await writeFile(
      path.join(consumer, directory, name),
      "import { NodeIdentityLineagePageSchema, type NodeIdentityLineagePage } from 'stitchdevkit/release';",
    );
  const result = await runProcess(
    [
      process.execPath,
      path.resolve(import.meta.dir, '../scripts/consumer-import-scan.ts'),
      consumer,
    ],
    consumer,
  );
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain('files read: 3');
  for (const name of files)
    expect(result.stdout).toContain(
      `${path.join(consumer, directory, name)}: stitchdevkit/release:`,
    );
  expect(result.stdout).not.toContain('stitchdevkit/release/read-only/lineage');
});
