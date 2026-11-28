import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { inspectNextBiomeProfile } from '../src/biome-profile-report.ts';

const tempRoot = temporaryRoots();

test('the next-profile report measures strict debt without rewriting by default', async () => {
  const root = await tempRoot('devkit-biome-profile-');
  const source = join(root, 'fixture.ts');
  const original = 'export const value: any = 1;\n';
  await writeFile(source, original);
  const packageRoot = resolve(import.meta.dir, '..');
  const report = await inspectNextBiomeProfile({
    root,
    packageRoot,
    current: 'core',
    paths: ['fixture.ts'],
    write: false,
    biomeBinary: resolve(devkitPackageRoot, '../../node_modules/.bin/biome'),
  });

  expect(report.next).toBe('strict');
  expect(report.addedRules).toContain('suspicious/noExplicitAny');
  expect(report.observedRules).toContain('suspicious/noExplicitAny');
  expect(report.files).toEqual([source]);
  expect(await readFile(source, 'utf8')).toBe(original);
});
