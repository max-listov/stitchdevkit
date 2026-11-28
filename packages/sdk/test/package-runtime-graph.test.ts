import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { runtimeGraphDigest } from '../src/package-runtime-graph.ts';

const tempRoot = temporaryRoots();

/** A staged package: a bundled runtime helper, a release-transition module with one relative import, and tooling beside them. */
async function staged(
  overrides: Record<string, string> = {},
): Promise<{ root: string; digest: () => Promise<string> }> {
  const root = await tempRoot('devkit-runtime-graph-');
  const files: Record<string, string> = {
    'release/src/runtime.js': 'export const runtime = 1;\n',
    'src/release-transition-entry.js':
      "import { x } from './transition-support.js';\nimport 'zod';\nexport { x };\nexport * from './release-transition-card/contract.js';\nexport * from './release-transition-journal/contract.js';\n",
    'src/release-transition-card/contract.js': 'export const describe = 1;\n',
    'src/release-transition-journal/contract.js': 'export const journal = 1;\n',
    'src/transition-support.js': 'export const x = 1;\n',
    'release/src/engine.js': 'export const engine = 1;\n',
    'quality/src/lint.js': 'export const lint = 1;\n',
    ...overrides,
  };
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return {
    root,
    digest: async () =>
      (await runtimeGraphDigest({ staged: root, dependencies: { zod: '4.6.5' } })).digest,
  };
}

test('a change to tooling beside the runtime leaves the digest as it was', async () => {
  const before = await (await staged()).digest();
  const tooling = await staged({
    'release/src/engine.js': 'export const engine = 2;\n',
    'quality/src/lint.js': 'export const lint = 2;\n',
  });
  expect(await tooling.digest()).toBe(before);
});

test('a change to the runtime helper, to a file release-transition reaches, or to a package it imports moves it', async () => {
  const before = await (await staged()).digest();
  const helper = await staged({
    'release/src/runtime.js': 'export const runtime = 2;\n',
  });
  expect(await helper.digest()).not.toBe(before);
  const support = await staged({ 'src/transition-support.js': 'export const x = 2;\n' });
  expect(await support.digest()).not.toBe(before);
  for (const leaf of [
    'release-transition-card/contract',
    'release-transition-journal/contract',
  ]) {
    const presentation = await staged({
      [`src/${leaf}.js`]: 'export const moved = 2;\n',
    });
    expect(await presentation.digest()).not.toBe(before);
  }
  const same = await staged();
  const moved = await runtimeGraphDigest({
    staged: same.root,
    dependencies: { zod: '4.7.0' },
  });
  expect(moved.digest).not.toBe(before);
});

test('an import of a package the package does not declare is refused', async () => {
  const unknown = await staged({ 'src/transition-support.js': "import 'left-pad';\n" });
  await expect(unknown.digest()).rejects.toThrow('runtime-graph-undeclared-package');
});
