import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { gateSource } from '../src/accountability/attestation-check.ts';
import { canonicalSourceDigest } from '../src/accountability/digests.ts';

const tempRoot = temporaryRoots();

/*
 * A verifier taking the gate lock stages its record as `.lock-<uuid>.tmp` beside the lock and
 * links it a moment later. A second verifier digesting the tree in that moment listed the file and
 * met it gone (`ENOENT`), or read bytes the next inspection would not see.
 */
test('a lock record being staged changes neither the source digest nor the dirty state', async () => {
  const root = await tempRoot('lock-staging-');
  await requireProcess(['git', 'init', '-q'], root);
  await requireProcess(['git', 'config', 'user.email', 'gate@example.com'], root);
  await requireProcess(['git', 'config', 'user.name', 'Gate'], root);
  await mkdir(path.join(root, '.devkit'));
  await writeFile(path.join(root, 'index.ts'), 'export {};\n');
  await requireProcess(['git', 'add', '.'], root);
  await requireProcess(['git', 'commit', '-q', '-m', 'base'], root);
  const before = await canonicalSourceDigest({ root, excludedPaths: [] });

  await writeFile(
    path.join(root, '.devkit/.lock-0b8a2f3e-1c4d-4e5f-8a9b-0c1d2e3f4a5b.tmp'),
    '{"pid":1}',
  );
  expect(await canonicalSourceDigest({ root, excludedPaths: [] })).toBe(before);
  expect(
    (await gateSource({ root, excludedPaths: [], excludedPatterns: [] })).dirty,
  ).toBe(false);

  /* Negative control: any other new file is source. */
  await writeFile(path.join(root, '.devkit/notes.tmp'), 'x');
  expect(await canonicalSourceDigest({ root, excludedPaths: [] })).not.toBe(before);
});
