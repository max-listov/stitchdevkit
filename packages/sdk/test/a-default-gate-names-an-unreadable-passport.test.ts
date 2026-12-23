import { expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { resolveConsumerGateDeclaration } from '../src/accountability/default-gate.ts';

/*
 * The default gate reads `.passport.json` to know whether it owes the quality step. A passport it
 * cannot read is a status that names why, not a raw errno thrown from under the resolution.
 */

const tempRoot = temporaryRoots();
const PASSPORT = `${JSON.stringify({
  schemaVersion: 1,
  identity: { repositoryId: 'owner/default-gate-fixture' },
  rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
})}\n`;

async function consumer(): Promise<string> {
  const root = await tempRoot('devkit-unreadable-passport-');
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'shop',
      private: true,
      scripts: { check: 'tsc', test: 'bun test' },
    }),
  );
  return root;
}

test('an unreadable .passport.json refuses by name instead of throwing a raw errno', async () => {
  const target = path.join(await tempRoot('devkit-passport-target-'), 'passport.json');
  await writeFile(target, PASSPORT);
  const cases: ReadonlyArray<readonly [string, (root: string) => Promise<void>, string]> =
    [
      [
        'symlink',
        (root) => symlink(target, path.join(root, '.passport.json')),
        '.passport.json is a symbolic link, which is not followed',
      ],
      [
        'empty',
        (root) => writeFile(path.join(root, '.passport.json'), ''),
        '.passport.json is not a regular file of 1 byte to 1 MiB',
      ],
      [
        'directory',
        (root) => mkdir(path.join(root, '.passport.json')),
        '.passport.json is not a regular file of 1 byte to 1 MiB',
      ],
    ];
  for (const [label, plant, reason] of cases) {
    const root = await consumer();
    await plant(root);
    const resolved = await resolveConsumerGateDeclaration(root);
    expect(resolved.status, label).toBe('unreadable-passport');
    if (resolved.status === 'unreadable-passport')
      expect(resolved.reason, label).toContain(reason);
  }
  /* The same passport as a regular file is read. */
  const readable = await consumer();
  await writeFile(path.join(readable, '.passport.json'), PASSPORT);
  expect((await resolveConsumerGateDeclaration(readable)).status).toBe('ok');
});
