import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  presetDuplicates,
  removeConfigurationPaths,
} from '../src/policy-preset-duplicates.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');

async function configured(text: string): Promise<{ configPath: string }> {
  const root = await tempRoot('devkit-preset-duplicates-');
  const configPath = path.join(root, 'biome.json');
  await writeFile(configPath, text);
  return { configPath };
}

const CONFIG = `{
  // why the line width is not the preset's
  "extends": ["stitchdevkit/quality/biome"],
  "formatter": { "indentStyle": "space", "lineWidth": 120 },
  "linter": { "rules": { "complexity": { "noExtraBooleanCast": "error" } } },
  "files": { "includes": ["src/**"] }
}
`;

test('values the preset already states are found, and what the project really sets is not', async () => {
  const { configPath } = await configured(CONFIG);
  const duplicates = presetDuplicates({ configPath, packageRoot: PACKAGE_ROOT }).map(
    (entry) => entry.join('.'),
  );
  expect(duplicates).toContain('formatter.indentStyle');
  expect(duplicates).toContain('linter.rules.complexity.noExtraBooleanCast');
  /* The negative controls: a different value, and a key the preset does not have. */
  expect(duplicates).not.toContain('formatter.lineWidth');
  expect(duplicates).not.toContain('files.includes');
});

test('removal keeps comments and the real settings, and leaves nothing empty behind', async () => {
  const { configPath } = await configured(CONFIG);
  const duplicates = presetDuplicates({ configPath, packageRoot: PACKAGE_ROOT });
  const written = removeConfigurationPaths(
    await readFile(configPath, 'utf8'),
    duplicates,
  );

  expect(written).toContain('// why the line width is not the preset');
  expect(written).toContain('"lineWidth": 120');
  expect(written).not.toContain('noExtraBooleanCast');
  expect(written).not.toContain('"linter"');
  await writeFile(configPath, written);
  expect(presetDuplicates({ configPath, packageRoot: PACKAGE_ROOT })).toEqual([]);
});
