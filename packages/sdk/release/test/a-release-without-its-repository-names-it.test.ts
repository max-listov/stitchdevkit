import { expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { assertReleaseRepository } from '../src/engine/stages/fetch-source.ts';

const tempRoot = temporaryRoots();

/*
 * The first release onto a node whose trusted bare repository was never created started `git` in a
 * directory that did not exist, and the operating system called that a missing `git`. The step is
 * refused naming the directory and how to create it.
 */
test('a node without the declared repository is refused naming it, and one with it passes', async () => {
  const root = await tempRoot('release-repository-');
  const missing = absentPath(root, 'repo.git');
  await expect(assertReleaseRepository(missing)).rejects.toThrow(
    `release-repository-missing: ${missing} does not exist on this node`,
  );
  const present = path.join(root, 'present.git');
  await mkdir(present);
  await assertReleaseRepository(present);
});
