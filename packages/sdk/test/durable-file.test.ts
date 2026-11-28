import { expect, test } from 'bun:test';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { AtomicFilePublicationError, writeFileAtomic } from 'stitchkit/files';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createDurableFileStore, DURABLE_FILE_MODE } from '../src/durable-file.ts';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('durable-file-');
  return { root, file: path.join(root, 'registry.json') };
}

test('durable publication preserves exact permissions and refuses overwrite', async () => {
  const { file, root } = await fixture();
  const store = createDurableFileStore();
  await store.create('old', file);
  expect((await stat(file)).mode & 0o777).toBe(DURABLE_FILE_MODE);
  await expect(store.create('new', file)).rejects.toThrow('EEXIST');
  expect(await readFile(file, 'utf8')).toBe('old');
  await store.replace('new', file);
  await store.sync(file);
  expect(await readFile(file, 'utf8')).toBe('new');
  expect(await readdir(root)).toEqual(['registry.json']);
});

test('primitive failure is propagated without acknowledging or rewriting retained bytes', async () => {
  const { file } = await fixture();
  await writeFileAtomic(file, 'old');
  const failure = new Error('primitive refusal');
  const store = createDurableFileStore(async () => {
    throw failure;
  });
  await expect(store.replace('new', file)).rejects.toBe(failure);
  expect(await readFile(file, 'utf8')).toBe('old');
});

test('publication evidence is propagated intact and a missing retained barrier refuses', async () => {
  const { file } = await fixture();
  const failure = new AtomicFilePublicationError(
    'directory-sync',
    new Error('directory sync'),
  );
  const store = createDurableFileStore(async () => {
    throw failure;
  });
  await expect(store.replace('new', file)).rejects.toBe(failure);
  await expect(createDurableFileStore().sync(file)).rejects.toThrow('ENOENT');
});
