import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { formatPreflight } from '../scripts/gates.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * Formatting and import order are what an edit most often leaves behind, and the lint stage found
 * them after the snapshot and the install. The gate asks Biome first, on the checkout, and writes
 * nothing: a tree it corrected in its own copy would not be the tree being reviewed.
 */

const tempRoot = temporaryRoots();
const biome = path.resolve(import.meta.dir, '../node_modules/.bin/biome');

async function checkout(source: string) {
  const root = await tempRoot('gate-format-preflight-');
  await mkdir(path.join(root, 'src'));
  /* Formatted as Biome writes it, so the file under test is the only thing that can be red. */
  await writeFile(
    path.join(root, 'biome.json'),
    '{ "formatter": { "indentStyle": "space" }, "linter": { "enabled": false } }\n',
  );
  await writeFile(path.join(root, 'src/a.ts'), source);
  return root;
}

const argv: [string, ...string[]] = [
  biome,
  'check',
  '--linter-enabled=false',
  '--error-on-warnings',
  '.',
];

test('a formatted tree passes the preflight', async () => {
  const root = await checkout('export const a = 1;\n');
  expect(await formatPreflight(root, argv)).toBeNull();
});

test('an unformatted tree stops the preflight, names the file and the fix, and is left as it is', async () => {
  const messy = 'export   const a   =   1\n';
  const root = await checkout(messy);
  const refusal = await formatPreflight(root, argv);
  expect(refusal).toStartWith('gate-format-preflight:');
  expect(refusal).toContain('src/a.ts');
  expect(refusal).toContain('bun run lint:fix');
  /* It only reads: the file is as it was written. */
  expect(await Bun.file(path.join(root, 'src/a.ts')).text()).toBe(messy);
});
