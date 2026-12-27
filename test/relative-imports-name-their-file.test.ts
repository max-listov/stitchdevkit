import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { mapConcurrently } from 'stitchkit/primitives';
import { moduleSpecifiers } from '../packages/sdk/src/module-specifiers.ts';
import { TRANSIENT_FIXTURE_DIRECTORY } from './fixtures/transient-fixtures.ts';

const ROOT = path.resolve(import.meta.dir, '..');
/** Installed bytes and consumer templates follow their own origin's spelling. */
const NOT_OURS = new Set(['node_modules', '.git', '.tsbuildinfo', 'templates']);

async function typescriptFiles(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (NOT_OURS.has(entry.name) || TRANSIENT_FIXTURE_DIRECTORY.test(entry.name))
      continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await typescriptFiles(file)));
    else if (entry.isFile() && /\.[cm]?tsx?$/.test(entry.name)) found.push(file);
  }
  return found;
}

/**
 * A relative import is written as the exact path of the file it names (`./a.ts`), so Bun and the
 * compiler read the same spelling and the build rewrites it to `./a.js` in the emitted package
 * without a resolver of its own. Extensionless and directory specifiers resolve under Bun and
 * fail under Node, which is why the package never ships them.
 */
export function importsNotNamingTheirFile(
  file: string,
  source: string,
  exists: (path: string) => boolean = existsSync,
): string[] {
  return moduleSpecifiers(file, source)
    .filter((edge) => edge.value.startsWith('.'))
    .filter((edge) => !exists(path.resolve(path.dirname(file), edge.value)))
    .map((edge) => edge.value);
}

/**
 * An `index.ts` is the list the package publishes: importing one function through it loads every
 * module the list names, in each test and at each start of a command. Inside the repository a
 * module names the file that declares what it uses, and only a list may read another list.
 */
export function importsThroughPublicList(file: string, source: string): string[] {
  if (path.basename(file) === 'index.ts') return [];
  return moduleSpecifiers(file, source)
    .map((edge) => edge.value)
    .filter((value) => value.startsWith('.') && path.basename(value) === 'index.ts');
}

test('every relative import of the repository is the exact path of a file on disk, and none goes through a public list', async () => {
  const allFiles = (
    await Promise.all(
      ['packages', 'scripts', 'test'].map((top) => typescriptFiles(path.join(ROOT, top))),
    )
  ).flat();
  const knownTs = new Set(allFiles);
  const exists = (target: string) => knownTs.has(target) || existsSync(target);
  const perFile = await mapConcurrently(allFiles, {
    limit: 32,
    run: async (file) => {
      const source = await readFile(file, 'utf8');
      const relativeEdges = moduleSpecifiers(file, source).filter((edge) =>
        edge.value.startsWith('.'),
      );
      const isIndex = path.basename(file) === 'index.ts';
      const dir = path.dirname(file);
      const bad: string[] = [];
      for (const edge of relativeEdges) {
        if (!exists(path.resolve(dir, edge.value)))
          bad.push(`${path.relative(ROOT, file)}: ${edge.value}`);
        if (!isIndex && path.basename(edge.value) === 'index.ts')
          bad.push(`${path.relative(ROOT, file)}: ${edge.value}`);
      }
      return bad;
    },
  });
  expect(perFile.flat()).toEqual([]);
  expect(allFiles.length).toBeGreaterThan(1500);
});

test('the check refuses an emitted-name, an extensionless and a directory specifier', () => {
  const existing = new Set(['/p/a.ts', '/p/dir/index.ts', '/p/data.json']);
  const exists = (file: string) => existing.has(file);
  const source = [
    "import { a } from './a.js';",
    "import { b } from './a';",
    "import { c } from './dir';",
    "export * from './dir/index.ts';",
    "import data from './data.json' with { type: 'json' };",
    "const lazy = () => import('./missing.ts');",
    "import { z } from 'zod';",
  ].join('\n');
  expect(importsNotNamingTheirFile('/p/entry.ts', source, exists)).toEqual([
    './a.js',
    './a',
    './dir',
    './missing.ts',
  ]);
});

test('the check refuses a module that reads a public list, static or lazy, and lets a list read another', () => {
  const source = [
    "import { a } from '../src/index.ts';",
    "import type { B } from './index.ts';",
    "const lazy = () => import('../src/adapters/index.ts');",
    "import { route } from './route-index.ts';",
  ].join('\n');
  expect(importsThroughPublicList('/p/entry.ts', source)).toEqual([
    '../src/index.ts',
    './index.ts',
    '../src/adapters/index.ts',
  ]);
  expect(importsThroughPublicList('/p/index.ts', source)).toEqual([]);
});
