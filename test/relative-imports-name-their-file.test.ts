import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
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

test('every relative import of the repository is the exact path of a file on disk', async () => {
  const offenders: string[] = [];
  let checked = 0;
  for (const top of ['packages', 'scripts', 'test'])
    for (const file of await typescriptFiles(path.join(ROOT, top))) {
      checked++;
      for (const specifier of importsNotNamingTheirFile(
        file,
        await readFile(file, 'utf8'),
      ))
        offenders.push(`${path.relative(ROOT, file)}: ${specifier}`);
    }
  expect(offenders).toEqual([]);
  expect(checked).toBeGreaterThan(1500);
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
