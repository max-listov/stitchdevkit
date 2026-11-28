import { expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  isMissing,
  lstatOrNull,
  orNullWhenAbsentSync,
  readDirentsOrEmpty,
  readdirOrEmpty,
  readTextOrNull,
  readTextOrNullSync,
  statOrNull,
} from '../packages/sdk/src/fs-presence.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();

test('the shared filesystem contract classifies only ENOENT as absence', async () => {
  for (const code of ['EACCES', 'ENOTDIR', 'EISDIR', 'EIO']) {
    const error = Object.assign(new Error(code), { code });
    expect(isMissing(error)).toBe(false);
    expect(() =>
      orNullWhenAbsentSync(() => {
        throw error;
      }),
    ).toThrow(error);
  }
  expect(isMissing(Object.assign(new Error('absent'), { code: 'ENOENT' }))).toBe(true);
  const root = await temp('devkit-presence-');
  const absent = path.join(root, 'absent');
  expect(await readTextOrNull(absent)).toBeNull();
  expect(readTextOrNullSync(absent)).toBeNull();
  expect(await readdirOrEmpty(absent)).toEqual([]);
  await writeFile(path.join(root, 'file'), 'value');
  await mkdir(path.join(root, 'directory'));
  await writeFile(path.join(root, 'directory/child'), 'child');
  await symlink(path.join(root, 'file'), path.join(root, 'link'));
  expect(await readTextOrNull(path.join(root, 'file'))).toBe('value');
  await expect(readTextOrNull(path.join(root, 'directory'))).rejects.toThrow();
  await expect(readdirOrEmpty(path.join(root, 'file'))).rejects.toThrow();
  await expect(readTextOrNull(path.join(root, 'file/child'))).rejects.toThrow();
  expect((await statOrNull(path.join(root, 'link')))?.isFile()).toBe(true);
  expect((await lstatOrNull(path.join(root, 'link')))?.isSymbolicLink()).toBe(true);
  expect(
    (await readDirentsOrEmpty(root, { recursive: true })).some(
      (entry) => entry.name === 'child',
    ),
  ).toBe(true);
});
