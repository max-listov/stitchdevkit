import { expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { stageLibrarySource } from '../src/package-library-source.ts';

const tempRoot = temporaryRoots();

test('library staging copies its declared sources while an unrelated build socket is live', async () => {
  const root = await tempRoot('devkit-library-inputs-');
  const packageRoot = path.join(root, 'source');
  const staged = path.join(root, 'staged');
  await mkdir(path.join(packageRoot, 'src'), { recursive: true });
  await mkdir(path.join(packageRoot, 'src/node_modules'), { recursive: true });
  await mkdir(path.join(packageRoot, 'release/templates'), { recursive: true });
  await mkdir(path.join(packageRoot, 'test'), { recursive: true });
  const files = ['src', 'release/templates', 'CHANGELOG.md'];
  const packageBytes = JSON.stringify({ name: 'stitchdevkit', files });
  await writeFile(path.join(packageRoot, 'package.json'), packageBytes);
  await writeFile(path.join(packageRoot, 'src/index.ts'), 'export const value = 1;');
  await writeFile(path.join(packageRoot, 'src/node_modules/shadow'), 'not an input');
  await writeFile(path.join(packageRoot, 'test/runtime-state'), 'not an input');
  await writeFile(path.join(packageRoot, 'README.md'), 'public library');
  await writeFile(path.join(packageRoot, 'LICENSE'), 'library license');
  await writeFile(path.join(packageRoot, 'CHANGELOG.md'), 'library change');
  await writeFile(path.join(packageRoot, 'release/templates/runtime.json'), '{}');
  const socket = net.createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(path.join(packageRoot, '.fixture-00000000.bun-build'), resolve);
  });
  try {
    await stageLibrarySource({ packageRoot, staged, files });
    expect((await readdir(staged)).sort()).toEqual([
      'CHANGELOG.md',
      'LICENSE',
      'README.md',
      'package.json',
      'release',
      'src',
    ]);
    expect(await readFile(path.join(staged, 'package.json'), 'utf8')).toBe(packageBytes);
    expect(await readFile(path.join(staged, 'src/index.ts'), 'utf8')).toBe(
      'export const value = 1;',
    );
    expect(await readdir(path.join(staged, 'src'))).toEqual(['index.ts']);
    expect(await readFile(path.join(staged, 'LICENSE'), 'utf8')).toBe('library license');
    expect(
      await readFile(path.join(staged, 'release/templates/runtime.json'), 'utf8'),
    ).toBe('{}');
  } finally {
    await new Promise<void>((resolve, reject) =>
      socket.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test('a source written under a private umask is staged with the modes Git records', async () => {
  const root = await tempRoot('devkit-library-modes-');
  const packageRoot = path.join(root, 'source');
  const staged = path.join(root, 'staged');
  await mkdir(path.join(packageRoot, 'src/nested'), { recursive: true });
  await writeFile(
    path.join(packageRoot, 'package.json'),
    '{"name":"fixture","files":["src"]}',
  );
  await writeFile(path.join(packageRoot, 'src/cli.ts'), '#!/usr/bin/env bun\n');
  await writeFile(path.join(packageRoot, 'src/nested/plain.ts'), 'export {};\n');
  await chmod(path.join(packageRoot, 'src/cli.ts'), 0o700);
  await chmod(path.join(packageRoot, 'src/nested/plain.ts'), 0o600);
  await chmod(path.join(packageRoot, 'src/nested'), 0o700);
  await stageLibrarySource({ packageRoot, staged, files: ['src'] });
  const mode = async (file: string) => (await stat(path.join(staged, file))).mode & 0o777;
  expect(await mode('src/cli.ts')).toBe(0o755);
  expect(await mode('src/nested/plain.ts')).toBe(0o644);
  expect(await mode('src/nested')).toBe(0o755);
  expect(await mode('package.json')).toBe(0o644);
});

test.each(['.', '..', '../outside', 'absolute'])(
  'an out-of-package library input %s refuses before writing the staging tree',
  async (file) => {
    const root = await tempRoot('devkit-library-invalid-input-');
    const packageRoot = path.join(root, 'source');
    const staged = path.join(root, 'staged');
    await mkdir(packageRoot);
    await writeFile(path.join(packageRoot, 'package.json'), '{}');
    const source = file === 'absolute' ? path.join(root, 'outside') : file;
    await expect(
      stageLibrarySource({ packageRoot, staged, files: [source] }),
    ).rejects.toThrow('library-source-path-outside-package');
    expect(await readdir(root)).toEqual(['source']);
  },
);

test('an absent declared source is a failure, never an omitted publication input', async () => {
  const root = await tempRoot('devkit-library-absent-input-');
  const packageRoot = path.join(root, 'source');
  await mkdir(packageRoot);
  await writeFile(path.join(packageRoot, 'package.json'), '{}');
  await expect(
    stageLibrarySource({
      packageRoot,
      staged: path.join(root, 'staged'),
      files: ['src'],
    }),
  ).rejects.toMatchObject({ code: 'ENOENT' });
});

test.each(['ancestor', 'selected', 'descendant', 'automatic'])(
  'a %s symlink never imports external bytes into the library tree',
  async (kind) => {
    const root = await tempRoot('devkit-library-symlink-');
    const packageRoot = path.join(root, 'source');
    const staged = path.join(root, 'staged');
    const external = path.join(root, 'external');
    await mkdir(packageRoot);
    await mkdir(path.join(external, 'templates'), { recursive: true });
    await writeFile(path.join(packageRoot, 'package.json'), '{}');
    await writeFile(path.join(external, 'templates/private'), 'outside publication');
    let files: string[];
    if (kind === 'ancestor') {
      await symlink(external, path.join(packageRoot, 'release'));
      files = ['release/templates'];
    } else if (kind === 'selected') {
      await symlink(path.join(external, 'templates'), path.join(packageRoot, 'src'));
      files = ['src'];
    } else if (kind === 'automatic') {
      await symlink(
        path.join(external, 'templates/private'),
        path.join(packageRoot, 'README'),
      );
      files = [];
    } else {
      await mkdir(path.join(packageRoot, 'src'));
      await symlink(
        path.join(external, 'templates/private'),
        path.join(packageRoot, 'src/private'),
      );
      files = ['src'];
    }
    await expect(stageLibrarySource({ packageRoot, staged, files })).rejects.toThrow(
      'library-source-unsafe-entry',
    );
    if (kind !== 'descendant')
      await expect(readdir(staged)).rejects.toMatchObject({ code: 'ENOENT' });
    else
      await expect(readFile(path.join(staged, 'src/private'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
  },
);
