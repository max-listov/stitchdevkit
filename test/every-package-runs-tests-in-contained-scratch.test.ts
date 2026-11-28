import { expect, test } from 'bun:test';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

/*
 * Bun reads the bunfig of the directory a `bun test` starts in, so the root preload contains
 * only a run started at the root. Each package carries its own, and so does each module inside a
 * package that has tests of its own (`packages/sdk/release`), or a run from its directory writes
 * every temporary root into the machine's shared /tmp.
 */

const ROOT = path.resolve(import.meta.dir, '..');
const PRELOAD = path.join(ROOT, 'test/scratch-preload.ts');

/** Every directory a person may start `bun test` in: a package, and a module with a test directory. */
async function testRoots(): Promise<string[]> {
  const packages = path.join(ROOT, 'packages');
  const roots: string[] = [];
  for (const entry of await readdir(packages, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const root = path.join(packages, entry.name);
    roots.push(root);
    for (const module of await readdir(root, { withFileTypes: true })) {
      if (
        !module.isDirectory() ||
        module.name === 'test' ||
        module.name === 'node_modules'
      )
        continue;
      // tolerates: a module without a test directory is not a place a test run starts.
      const tests = await stat(path.join(root, module.name, 'test')).catch(() => null);
      if (tests?.isDirectory()) roots.push(path.join(root, module.name));
    }
  }
  return roots;
}

test('every package and test module preloads the contained scratch for a bun test started in it', async () => {
  const roots = await testRoots();
  expect(roots.map((root) => path.relative(ROOT, root))).toEqual(
    expect.arrayContaining([
      'packages/sdk',
      'packages/sdk/release',
      'packages/sdk/quality',
    ]),
  );
  for (const root of roots) {
    const bunfig = await readFile(path.join(root, 'bunfig.toml'), 'utf8').catch(
      // tolerates: a directory without a bunfig is the failure this test names
      () => '',
    );
    const expected = JSON.stringify(path.relative(root, PRELOAD));
    expect({
      root: path.relative(ROOT, root),
      preloads: bunfig.includes(expected),
    }).toEqual({
      root: path.relative(ROOT, root),
      preloads: true,
    });
  }
});
