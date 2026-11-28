import { expect, test } from 'bun:test';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnUnderTest, stopProcessGroup } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until, untilRead } from '../../../test/fixtures/until.ts';
import { BoundedFileReadError, readBoundedRegularFile } from '../src/bounded-file.ts';

const roots = temporaryRoots();

test('hard-link churn changes ctime without changing the bounded file contents', async () => {
  const root = await roots('bounded-shared-inode-');
  const file = path.join(root, '.bun-tag');
  const ready = path.join(root, 'ready');
  const alias = path.join(root, 'linked');
  const content = `sha512-${Buffer.alloc(64).toString('base64')}`;
  await writeFile(file, content);
  const before = await lstat(file);
  const worker = spawnUnderTest(
    [
      process.execPath,
      '-e',
      `
import { linkSync, unlinkSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(ready)}, 'ready');
for (;;) { linkSync(${JSON.stringify(file)}, ${JSON.stringify(alias)}); unlinkSync(${JSON.stringify(alias)}); }
`,
    ],
    { stdout: 'ignore', stderr: 'inherit' },
  );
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
