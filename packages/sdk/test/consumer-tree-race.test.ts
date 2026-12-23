import { expect, test } from 'bun:test';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { runFiniteCommand } from '../src/command.ts';
import { walkConsumerFiles } from '../src/consumer-update/consumer-tree.ts';
import { scanConsumerReferences } from '../src/consumer-update/stale-references.ts';

const tempRoot = temporaryRoots();

test('a vanished enumerated child does not hide stable files or an actual stale pin', async () => {
  const root = await tempRoot('consumer-directory-race-');
  const files = await Promise.all(
    ['left', 'right'].map(async (name) => {
      const directory = path.join(root, name);
      await mkdir(directory);
      const file = path.join(directory, 'source.ts');
      await writeFile(file, 'old-sdk.tgz');
      return file;
    }),
  );
  expect((await Array.fromAsync(walkConsumerFiles(root))).sort()).toEqual(
    [...files].sort(),
  );
  const walker = walkConsumerFiles(root);
  const first = await walker.next();
  if (first.done) throw new Error('the consumer tree contained no source');
  const source = first.value;
  expect(files).toContain(source);
  for (const file of files) {
    if (file !== source) await rm(path.dirname(file), { recursive: true });
  }
  expect(await Array.fromAsync(walker)).toEqual([]);
  const result = await scanConsumerReferences({
    consumerRoot: root,
    removedFiles: ['old-sdk.tgz'],
    ownedFiles: [],
  });
  expect(result.staleReferences).toEqual([
    { file: path.relative(root, source), line: 1, name: 'old-sdk.tgz', kind: 'name' },
  ]);
});

test('the root must exist and an inaccessible child remains a refusal', async () => {
  // Outside the run scratch: the run measures it, and a directory it cannot read stops the run.
  const root = await tempRoot.under('/tmp', 'devkit-unreadable-');
  await expect(
    Array.fromAsync(walkConsumerFiles(path.join(root, 'missing'))),
  ).rejects.toMatchObject({ code: 'ENOENT' });
  if (process.getuid?.() === 0) return; // The native unprivileged gate executes the permission control.
  const child = path.join(root, 'denied');
  await mkdir(child);
  await chmod(child, 0);
  try {
    await expect(Array.fromAsync(walkConsumerFiles(root))).rejects.toMatchObject({
      code: 'EACCES',
    });
  } finally {
    await chmod(child, 0o700);
  }
});

test('removal of the scan root during enumeration is not a successful partial scan', async () => {
  const root = await tempRoot('consumer-root-disappears-');
  await writeFile(path.join(root, 'source.ts'), 'source');
  const walker = walkConsumerFiles(root);
  expect((await walker.next()).done).toBeFalse();
  await rm(root, { recursive: true });
  await expect(Array.fromAsync(walker)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('gitignored build output is not read or reported as maintained stale source', async () => {
  const root = await tempRoot('consumer-ignored-output-');
  const git = await runFiniteCommand({
    argv: ['git', 'init', '-q', root],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 4096 } },
    timeoutMs: 10_000,
  });
  expect(git.exitCode).toBe(0);
  await writeFile(path.join(root, '.gitignore'), 'build/\n');
  await writeFile(path.join(root, 'source.ts'), 'old-sdk.tgz');
  await mkdir(path.join(root, 'build'));
  const output = path.join(root, 'build', 'dev.js');
  await writeFile(output, 'old-sdk.tgz');
  await chmod(output, 0);
  try {
    const result = await scanConsumerReferences({
      consumerRoot: root,
      removedFiles: ['old-sdk.tgz'],
      ownedFiles: [],
    });
    expect(result.staleReferences.map((entry) => entry.file)).toEqual(['source.ts']);
  } finally {
    await chmod(output, 0o600);
  }
});
