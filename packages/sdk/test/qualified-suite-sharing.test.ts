import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { archivedQualifiedSuite } from './fixtures/qualified-suite.ts';

const tempRoot = temporaryRoots();

/** An author tree the suite is named after: a repository with one file the gate counts. */
async function authorTree(root: string) {
  const author = path.join(root, 'author');
  await mkdir(author, { recursive: true });
  await git(author, 'init', '-q');
  await writeFile(path.join(author, 'source.ts'), 'export const source = 1;\n');
  return author;
}

/** A stand-in pack that counts itself and leaves what a suite holds: archives and a manifest. */
function countedPack(packs: { count: number }, during?: () => Promise<void>) {
  return async (scratch: string) => {
    packs.count += 1;
    await during?.();
    const archives = path.join(scratch, 'archives');
    await mkdir(archives, { recursive: true });
    await writeFile(path.join(archives, 'suite.json'), `{"pack":${packs.count}}\n`);
    return { manifestPath: path.join(archives, 'suite.json') };
  };
}

test('the run packs one qualified suite per author tree and gives each caller its own copy', async () => {
  const root = await tempRoot('qualified-suite-shared-');
  const author = await authorTree(root);
  const sharedRoot = path.join(root, 'shared');
  const packs = { count: 0 };
  const seams = { author, sharedRoot, pack: countedPack(packs) };

  const first = await archivedQualifiedSuite(path.join(root, 'first'), seams);
  const second = await archivedQualifiedSuite(path.join(root, 'second'), seams);
  expect(packs.count).toBe(1);
  expect(second.manifestPath).not.toBe(first.manifestPath);
  expect(await readFile(second.manifestPath, 'utf8')).toBe('{"pack":1}\n');

  /* Another tree is another suite and a real pack. */
  await writeFile(path.join(author, 'source.ts'), 'export const source = 2;\n');
  const changed = await archivedQualifiedSuite(path.join(root, 'changed'), seams);
  expect(packs.count).toBe(2);
  expect(await readFile(changed.manifestPath, 'utf8')).toBe('{"pack":2}\n');
  expect(
    (await readdir(sharedRoot)).filter((name) => name.startsWith('suite-')),
  ).toHaveLength(2);
});

test('a suite whose tree changed while it was packed is refused and never published', async () => {
  const root = await tempRoot('qualified-suite-moved-');
  const author = await authorTree(root);
  const sharedRoot = path.join(root, 'shared');
  const packs = { count: 0 };
  const edit = () =>
    writeFile(path.join(author, 'source.ts'), 'export const source = 3;\n');
  await expect(
    archivedQualifiedSuite(path.join(root, 'moved'), {
      author,
      sharedRoot,
      pack: countedPack(packs, edit),
    }),
  ).rejects.toThrow('qualified-suite-source-changed');
  expect((await readdir(sharedRoot)).filter((name) => name.startsWith('suite-'))).toEqual(
    [],
  );
});
