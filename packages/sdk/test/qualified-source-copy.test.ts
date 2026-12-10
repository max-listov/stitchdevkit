import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { TRANSIENT_FIXTURE_DIRECTORY } from '../../../test/fixtures/transient-fixtures.ts';
import { copyQualifiedSource } from './fixtures/qualified-suite.ts';

const temp = temporaryRoots();

async function source() {
  const root = await temp('qualified-copy-');
  const author = path.join(root, 'src');
  const staged = path.join(root, 'dst');
  await mkdir(author);
  await writeFile(path.join(author, 'package.json'), '{"version":"0.224.0"}');
  await writeFile(
    path.join(author, '.ordinary.bun-build.ts'),
    'export const value = 42;',
  );
  await mkdir(path.join(author, 'node_modules'));
  await writeFile(path.join(author, 'node_modules/cache'), 'not source');
  return { author, staged };
}

async function withSocket(file: string, run: () => Promise<void>) {
  const socket = net.createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(file, resolve);
  });
  try {
    await run();
  } finally {
    await new Promise<void>((resolve, reject) =>
      socket.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

test('a live compiler socket is not copied, while similarly named author bytes remain exact', async () => {
  const { author, staged } = await source();
  await withSocket(
    path.join(author, '.e6583c8611c48465-00000000.bun-build'),
    async () => {
      await copyQualifiedSource(author, staged);
      expect((await readdir(staged)).sort()).toEqual([
        '.ordinary.bun-build.ts',
        'package.json',
      ]);
      expect(await readFile(path.join(staged, 'package.json'), 'utf8')).toBe(
        '{"version":"0.224.0"}',
      );
      expect(await readFile(path.join(staged, '.ordinary.bun-build.ts'), 'utf8')).toBe(
        'export const value = 42;',
      );
    },
  );
});

test('an unrelated unsupported socket still refuses instead of being hidden by a catch', async () => {
  const { author, staged } = await source();
  await withSocket(path.join(author, 'unknown.sock'), async () => {
    await expect(copyQualifiedSource(author, staged)).rejects.toThrow();
  });
});

/*
 * Quality's tests make directories inside the package and remove them when they end, while other
 * tests copy the whole tree. A copy that listed such a directory and then looked at it died with
 * ENOENT, at random, more often the more tests ran together. The copier leaves them out before it
 * looks, and it leaves out exactly what the ignore file names, no more.
 */
test('a transient fixture directory is not copied, and the sources beside it are', async () => {
  const { author, staged } = await source();
  for (const fixture of [
    '.quality-fixture-x1',
    '.semantic-fixture-x2',
    '.portability-fixture-x3',
    '.chromium-probe-x4',
  ]) {
    await mkdir(path.join(author, 'quality', fixture), { recursive: true });
    await writeFile(path.join(author, 'quality', fixture, 'a.ts'), 'export {};');
  }
  await mkdir(path.join(author, 'quality/src'), { recursive: true });
  await writeFile(path.join(author, 'quality/src/report.ts'), 'export {};');
  await copyQualifiedSource(author, staged);
  expect((await readdir(path.join(staged, 'quality'))).sort()).toEqual(['src']);
});

test('the copier skips the directories the ignore file names for fixtures, and no source directory', async () => {
  const root = path.resolve(import.meta.dir, '../../..');
  const ignored = async (relative: string) =>
    (await runProcess(['git', 'check-ignore', '-q', relative], root)).exitCode === 0;
  /* Where each kind is made: beside the package's manifest, or in its Quality directory. */
  for (const [name, parent] of [
    ['.quality-fixture-x', 'packages/sdk/quality'],
    ['.semantic-fixture-x', 'packages/sdk/quality'],
    ['.portability-fixture-x', 'packages/sdk'],
    ['.chromium-probe-x', 'packages/sdk/release/test'],
  ]) {
    expect(TRANSIENT_FIXTURE_DIRECTORY.test(String(name)), name).toBe(true);
    expect(await ignored(`${parent}/${name}/a.ts`), name).toBe(true);
  }
  for (const name of [
    'src',
    'test',
    'configs',
    '.devkit',
    'fixtures',
    'quality-fixture-x',
  ])
    expect(TRANSIENT_FIXTURE_DIRECTORY.test(name), name).toBe(false);
});
