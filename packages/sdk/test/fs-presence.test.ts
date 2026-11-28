import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  isMissing,
  lstatOrNull,
  orNullWhenAbsent,
  presenceOf,
} from '../src/fs-presence.ts';

const tempRoot = temporaryRoots();

/** A path whose read fails for a reason that is not absence, and that fails the same way for root. */
async function unreadable(root: string) {
  const directory = path.join(root, 'a-directory-where-a-file-belongs');
  await mkdir(directory);
  const loop = path.join(root, 'loop');
  await symlink(loop, loop);
  const below = path.join(root, 'file');
  await writeFile(below, 'x');
  return { directory, loop, belowAFile: path.join(below, 'child') };
}

test('only ENOENT is absence', async () => {
  const root = await tempRoot('fs-presence-');
  const missing = await readFile(path.join(root, 'nothing')).catch((error) => error);
  expect(isMissing(missing)).toBe(true);
  const { directory, loop, belowAFile } = await unreadable(root);
  for (const target of [directory, loop, belowAFile]) {
    const failure = await readFile(target).catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(isMissing(failure)).toBe(false);
  }
  expect(isMissing('ENOENT')).toBe(false);
  expect(isMissing(new Error('ENOENT'))).toBe(false);
});

test('presenceOf tells a value from nothing from an unanswered read', async () => {
  const root = await tempRoot('fs-presence-');
  await writeFile(path.join(root, 'file'), 'hello');
  expect(await presenceOf(() => readFile(path.join(root, 'file'), 'utf8'))).toEqual({
    status: 'ok',
    value: 'hello',
  });
  expect(await presenceOf(() => readFile(path.join(root, 'nothing'), 'utf8'))).toEqual({
    status: 'absent',
  });
  const { directory, belowAFile } = await unreadable(root);
  for (const target of [directory, belowAFile]) {
    const read = await presenceOf(() => readFile(target, 'utf8'));
    expect(read.status).toBe('unavailable');
    if (read.status === 'unavailable') expect(read.cause).toBeInstanceOf(Error);
  }
  expect(await presenceOf(() => readdir(path.join(root, 'nothing')))).toEqual({
    status: 'absent',
  });
});

test('orNullWhenAbsent turns absence into null and raises every other failure unchanged', async () => {
  const root = await tempRoot('fs-presence-');
  expect(await orNullWhenAbsent(() => readFile(path.join(root, 'nothing')))).toBeNull();
  const { directory } = await unreadable(root);
  await expect(orNullWhenAbsent(() => readFile(directory))).rejects.toMatchObject({
    code: 'EISDIR',
  });
});

test('lstatOrNull: absence is null, presence is metadata, a link is not followed', async () => {
  const root = await tempRoot('fs-presence-');
  const file = path.join(root, 'file');
  await writeFile(file, 'x');
  const dangling = path.join(root, 'dangling');
  await symlink(path.join(root, 'nowhere'), dangling);
  expect(await lstatOrNull(path.join(root, 'absent'))).toBeNull();
  expect((await lstatOrNull(file))?.isFile()).toBe(true);
  /* A dangling link exists as a link; following it would report absence. */
  expect((await lstatOrNull(dangling))?.isSymbolicLink()).toBe(true);
  /* A parent that is a file is a damaged layout, not an empty slot. */
  await expect(lstatOrNull(path.join(file, 'below-a-file'))).rejects.toMatchObject({
    code: 'ENOTDIR',
  });
});
