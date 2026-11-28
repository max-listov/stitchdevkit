import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { gateSource } from '../src/accountability/attestation-check.ts';

const tempRoot = temporaryRoots();

/*
 * `git status --porcelain -z` follows a rename with the original path alone, without the two
 * status characters of the first record. A reader that cuts three characters from every record
 * turns that original into a different path and reports a tree dirty that holds only excluded files.
 */
test('a staged rename between excluded paths leaves the tree clean, and one outside them dirty', async () => {
  const root = await tempRoot('gate-source-rename-');
  await requireProcess(['git', 'init', '-q'], root);
  await requireProcess(['git', 'config', 'user.email', 'gate@example.com'], root);
  await requireProcess(['git', 'config', 'user.name', 'Gate'], root);
  await writeFile(path.join(root, 'old-evidence.txt'), 'evidence\n');
  await writeFile(path.join(root, 'kept.txt'), 'kept\n');
  await requireProcess(['git', 'add', '.'], root);
  await requireProcess(['git', 'commit', '-q', '-m', 'base'], root);
  await requireProcess(['git', 'mv', 'old-evidence.txt', 'new-evidence.txt'], root);

  const excluded = ['old-evidence.txt', 'new-evidence.txt'];
  expect(
    (await gateSource({ root, excludedPaths: excluded, excludedPatterns: [] })).dirty,
  ).toBe(false);
  /* Negative control: the same rename is a change when its paths are not excluded. */
  expect(
    (await gateSource({ root, excludedPaths: [], excludedPatterns: [] })).dirty,
  ).toBe(true);
});

test('a consumer below the top level reads its own subtree with its own paths', async () => {
  const top = await tempRoot('gate-source-subtree-');
  const root = path.join(top, 'app');
  await requireProcess(['git', 'init', '-q'], top);
  await requireProcess(['git', 'config', 'user.email', 'gate@example.com'], top);
  await requireProcess(['git', 'config', 'user.name', 'Gate'], top);
  await requireProcess(['mkdir', 'app'], top);
  await writeFile(path.join(root, 'kept.txt'), 'kept\n');
  await requireProcess(['git', 'add', '.'], top);
  await requireProcess(['git', 'commit', '-q', '-m', 'base'], top);
  await writeFile(path.join(top, 'outside.txt'), 'outside\n');
  await writeFile(path.join(root, 'evidence.txt'), 'evidence\n');

  expect(
    (await gateSource({ root, excludedPaths: ['evidence.txt'], excludedPatterns: [] }))
      .dirty,
  ).toBe(false);
  /* Negative control: an unexcluded change inside the consumer is dirty. */
  await writeFile(path.join(root, 'kept.txt'), 'changed\n');
  expect(
    (await gateSource({ root, excludedPaths: ['evidence.txt'], excludedPatterns: [] }))
      .dirty,
  ).toBe(true);
});
