import { expect, test } from 'bun:test';
import { link, lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnUnderTest, stopProcessGroup } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until, untilRead } from '../../../test/fixtures/until.ts';
import {
  BoundedFileReadError,
  readBoundedRegularBytes,
  readBoundedRegularFile,
} from '../src/bounded-file.ts';
import { readPackageImportInventory } from '../src/package-import-inventory.ts';

const roots = temporaryRoots();

/** A program that links `file` a second time and takes the link away, without an end. */
const linkChurn = (file: string, alias: string, ready: string): string => `
import { linkSync, unlinkSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(ready)}, 'ready');
for (;;) { linkSync(${JSON.stringify(file)}, ${JSON.stringify(alias)}); unlinkSync(${JSON.stringify(alias)}); }
`;

test('hard-link churn changes ctime without changing the bounded file contents', async () => {
  const root = await roots('bounded-shared-inode-');
  const file = path.join(root, '.bun-tag');
  const ready = path.join(root, 'ready');
  const alias = path.join(root, 'linked');
  const content = `sha512-${Buffer.alloc(64).toString('base64')}`;
  await writeFile(file, content);
  const before = await lstat(file);
  const worker = spawnUnderTest([process.execPath, '-e', linkChurn(file, alias, ready)], {
    stdout: 'ignore',
    stderr: 'inherit',
  });
  try {
    await until(() => Bun.file(ready).exists());
    await untilRead(
      async () => {
        try {
          await readBoundedRegularFile(file, 95);
          return false;
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !error.message.includes('changed while reading')
          )
            throw error;
          return true;
        }
      },
      (value) => value,
      5000,
      'strict reader observes hard-link ctime churn',
    );
    const after = await lstat(file);
    expect(after.ctimeMs).not.toBe(before.ctimeMs);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.size).toBe(before.size);
    expect(await readFile(file, 'utf8')).toBe(content);
    for (let index = 0; index < 100; index++)
      expect(await readBoundedRegularFile(file, 95, { sharedInode: true })).toBe(content);
  } finally {
    await stopProcessGroup(worker);
  }
});

test('an installed package is read while another project is installed from the same cache', async () => {
  const root = await roots('installed-shared-inode-');
  const file = path.join(root, 'lib/package-imports.json');
  const ready = path.join(root, 'ready');
  await mkdir(path.dirname(file));
  await writeFile(
    file,
    JSON.stringify({ schema: 'devkit-package-imports/v1', imports: { zod: ['zod'] } }),
  );
  const worker = spawnUnderTest(
    [process.execPath, '-e', linkChurn(file, path.join(root, 'cached'), ready)],
    { stdout: 'ignore', stderr: 'inherit' },
  );
  const read = () => readPackageImportInventory(root, { dependencies: { zod: '4.6.7' } });
  try {
    await until(() => Bun.file(ready).exists());
    for (let index = 0; index < 500; index++)
      expect((await read()).imports).toEqual({ zod: ['zod'] });
  } finally {
    await stopProcessGroup(worker);
  }
  await rm(file);
  await expect(read()).rejects.toThrow(/import-inventory-unavailable: ENOENT/);
});

test('shared-inode reads still refuse overlapping in-place writes', async () => {
  const root = await roots('bounded-shared-write-');
  const file = path.join(root, 'mutable');
  const ready = path.join(root, 'ready');
  await writeFile(file, Buffer.alloc(16384, 65));
  const worker = spawnUnderTest(
    [
      process.execPath,
      '-e',
      `
import { openSync, writeSync, writeFileSync } from 'node:fs';
const data = Buffer.alloc(16384, 66);
const other = Buffer.alloc(16384, 67);
const fd = openSync(${JSON.stringify(file)}, 'r+');
writeFileSync(${JSON.stringify(ready)}, 'ready');
for (;;) { writeSync(fd, data, 0, data.length, 0); writeSync(fd, other, 0, other.length, 0); }
`,
    ],
    { stdout: 'ignore', stderr: 'inherit' },
  );
  try {
    await until(() => Bun.file(ready).exists());
    await untilRead(
      async () => {
        try {
          await readBoundedRegularFile(file, 16384, { sharedInode: true });
          return false;
        } catch (error) {
          if (
            !(error instanceof BoundedFileReadError) ||
            !error.message.includes('changed while reading')
          )
            throw error;
          return true;
        }
      },
      (value) => value,
      5000,
      'shared reader refuses a changed write snapshot',
    );
    expect((await lstat(file)).size).toBe(16384);
  } finally {
    await stopProcessGroup(worker);
  }
});

test('singleLink accepts an exact anchored companion hard link and refuses external, third, self, or symlinked companions', async () => {
  const root = await roots('bounded-companion-');
  const releaseFile = path.join(root, 'releases', 'a'.repeat(40), '.passport.json');
  const workspaceDir = path.join(root, 'build-workspace');
  const workspaceFile = path.join(workspaceDir, '.passport.json');
  await mkdir(path.dirname(releaseFile), { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(releaseFile, '{"ok":true}\n');
  await link(releaseFile, workspaceFile);

  const companion = {
    root,
    relativePath: path.join('build-workspace', '.passport.json'),
    primaryPath: releaseFile,
  };

  /* Positive control: exact nlink === 2 with anchored companion in build-workspace succeeds. */
  expect(
    (
      await readBoundedRegularBytes(releaseFile, 1024, {
        singleLink: true,
        allowedHardLinkCompanion: companion,
      })
    ).toString('utf8'),
  ).toBe('{"ok":true}\n');

  /* Negative control 1: without companion declaration, nlink === 2 fails with reason hard-linked. */
  const refusedWithoutCompanion = await readBoundedRegularBytes(releaseFile, 1024, {
    singleLink: true,
  }).catch((error: unknown) => error);
  expect(refusedWithoutCompanion).toBeInstanceOf(BoundedFileReadError);
  expect(
    refusedWithoutCompanion instanceof BoundedFileReadError
      ? refusedWithoutCompanion.reason
      : null,
  ).toBe('hard-linked');

  /* Negative control 2: self-referential companion (pointing to the primary path itself) is refused. */
  const refusedSelf = await readBoundedRegularBytes(releaseFile, 1024, {
    singleLink: true,
    allowedHardLinkCompanion: {
      root,
      relativePath: path.join('releases', 'a'.repeat(40), '.passport.json'),
      primaryPath: releaseFile,
    },
  }).catch((error: unknown) => error);
  expect(refusedSelf).toBeInstanceOf(BoundedFileReadError);
  expect(refusedSelf instanceof BoundedFileReadError ? refusedSelf.reason : null).toBe(
    'hard-linked',
  );

  /* Negative control 3: a third hard link outside the deployment root turns nlink to 3 and fails closed. */
  const outsideRoot = await roots('bounded-companion-outside-');
  const externalLink = path.join(outsideRoot, 'leaked.json');
  await link(releaseFile, externalLink);
  const refusedThird = await readBoundedRegularBytes(releaseFile, 1024, {
    singleLink: true,
    allowedHardLinkCompanion: companion,
  }).catch((error: unknown) => error);
  expect(refusedThird).toBeInstanceOf(BoundedFileReadError);
  expect(refusedThird instanceof BoundedFileReadError ? refusedThird.reason : null).toBe(
    'hard-linked',
  );

  /* Negative control 4: symlinked build-workspace pointing at the external file is refused even with nlink === 2. */
  const symlinkRoot = await roots('bounded-companion-symlink-');
  const symReleaseFile = path.join(
    symlinkRoot,
    'releases',
    'b'.repeat(40),
    '.passport.json',
  );
  const symOutside = path.join(outsideRoot, 'external-dir');
  await mkdir(path.dirname(symReleaseFile), { recursive: true });
  await mkdir(symOutside, { recursive: true });
  await writeFile(symReleaseFile, '{"ok":true}\n');
  await link(symReleaseFile, path.join(symOutside, '.passport.json'));
  await symlink(symOutside, path.join(symlinkRoot, 'build-workspace'));
  const refusedSymlink = await readBoundedRegularBytes(symReleaseFile, 1024, {
    singleLink: true,
    allowedHardLinkCompanion: {
      root: symlinkRoot,
      relativePath: path.join('build-workspace', '.passport.json'),
      primaryPath: symReleaseFile,
    },
  }).catch((error: unknown) => error);
  expect(refusedSymlink).toBeInstanceOf(BoundedFileReadError);
  expect(
    refusedSymlink instanceof BoundedFileReadError ? refusedSymlink.reason : null,
  ).toBe('hard-linked');
});
