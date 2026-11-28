import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { materializeDependencyContent } from '../src/engine/dependency-content-store.ts';
import {
  objectFingerprint,
  sameFingerprint,
} from '../src/engine/dependency-object-proof.ts';
import { dependencyTopology } from '../src/engine/dependency-topology.ts';

/*
 * A dependency proof was keyed on ctime, and this store links every object into
 * each release that holds it and unlinks it as old releases are collected. Both
 * move ctime, so the proof one release recorded was stale by the next and a
 * reuse could never succeed. These tests hold the proof across exactly those
 * neighbours, and hold the refusals it must still make.
 */

const tempRoot = temporaryRoots();

const reuse = { prepareCacheKey: '7'.repeat(64), runnerSha256: '8'.repeat(64) };

async function bench() {
  const root = await tempRoot('devkit-dependency-proof-');
  const stateRoot = path.join(root, 'state');
  const releaseRoot = (sha: string) => path.join(root, 'releases', sha);
  const install = async (sha: string, files: Record<string, string>) => {
    for (const [relative, contents] of Object.entries(files)) {
      const target = path.join(releaseRoot(sha), 'node_modules', relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, contents);
    }
  };
  const seal = (sha: string) =>
    materializeDependencyContent({
      releaseRoot: releaseRoot(sha),
      stateRoot,
      releaseSha: sha,
      roots: ['node_modules'],
      reuse,
    });
  const objectPath = async () => {
    const objects = path.join(stateRoot, 'dependency-content/v1/objects');
    const [prefix] = await readdir(objects);
    if (!prefix) throw new Error('no object was published');
    const [name] = await readdir(path.join(objects, prefix));
    if (!name) throw new Error('no object was published');
    return path.join(objects, prefix, name);
  };
  return { root, releaseRoot, install, seal, objectPath };
}

describe('a dependency proof survives the releases around it', () => {
  test('a reuse succeeds after the previous release was collected', async () => {
    const { releaseRoot, install, seal } = await bench();
    const files = { 'pkg/index.js': 'module.exports = 1;\n', 'pkg/package.json': '{}\n' };
    await install('a'.repeat(40), files);
    await seal('a'.repeat(40));
    await install('b'.repeat(40), files);
    expect((await seal('b'.repeat(40))).proof).toBe('reused');
    /* Collection unlinks the oldest release: every shared object's ctime moves. */
    await rm(releaseRoot('a'.repeat(40)), { recursive: true, force: true });
    await install('c'.repeat(40), files);
    const third = await seal('c'.repeat(40));
    expect(third.reuseRefusal).toBeNull();
    expect(third.proof).toBe('reused');
  });

  test('a store object written after its proof is hashed again and refused', async () => {
    const { install, seal, objectPath } = await bench();
    await install('a'.repeat(40), { 'pkg/index.js': 'original bytes\n' });
    await seal('a'.repeat(40));
    const object = await objectPath();
    const proven = await objectFingerprint(object);
    /* Same size, different bytes: only the content can tell them apart. */
    await writeFile(object, 'corrupt  bytes\n');
    expect(sameFingerprint(await objectFingerprint(object), proven)).toBe(false);
    await install('b'.repeat(40), { 'pkg/index.js': 'original bytes\n', 'pkg/x': '1' });
    await expect(seal('b'.repeat(40))).rejects.toThrow(
      'dependency-content-object-corrupt',
    );
  });

  /*
   * An install inside a release that marks a package bin executable changes the mode of the
   * shared inode, and so of the store object. The bytes are the recorded ones, so the next
   * release puts the recorded mode back instead of refusing the object as corrupt.
   */
  test('a mode an install changed through a release tree is put back, the bytes unchanged', async () => {
    const { releaseRoot, install, seal, objectPath } = await bench();
    const bin = { 'pkg/bin.js': '#!/usr/bin/env node\n' };
    await install('a'.repeat(40), bin);
    await chmod(path.join(releaseRoot('a'.repeat(40)), 'node_modules/pkg/bin.js'), 0o644);
    await seal('a'.repeat(40));
    const object = await objectPath();
    await chmod(path.join(releaseRoot('a'.repeat(40)), 'node_modules/pkg/bin.js'), 0o777);
    expect((await stat(object)).mode & 0o7777).toBe(0o777);
    await install('b'.repeat(40), { ...bin, 'pkg/x': '1' });
    await chmod(path.join(releaseRoot('b'.repeat(40)), 'node_modules/pkg/bin.js'), 0o644);
    await seal('b'.repeat(40));
    expect((await stat(object)).mode & 0o7777).toBe(0o644);
  });

  test('a mode change over different bytes is refused naming the object', async () => {
    const { install, seal, objectPath } = await bench();
    await install('a'.repeat(40), { 'pkg/index.js': 'original bytes\n' });
    await seal('a'.repeat(40));
    const object = await objectPath();
    await writeFile(object, 'corrupt  bytes\n');
    await chmod(object, 0o777);
    await install('b'.repeat(40), { 'pkg/index.js': 'original bytes\n', 'pkg/x': '1' });
    await expect(seal('b'.repeat(40))).rejects.toThrow(
      `dependency-content-object-corrupt: ${object}: mode 777 and content differ`,
    );
  });

  test('a forged mtime still cannot carry a proof past a size change', async () => {
    const { install, seal, objectPath } = await bench();
    await install('a'.repeat(40), { 'pkg/index.js': 'original bytes\n' });
    await seal('a'.repeat(40));
    const object = await objectPath();
    const before = await objectFingerprint(object);
    /* Writing the content back with its old mtime is forging, and it is caught
     * only because the new bytes differ in size — the documented boundary. */
    await writeFile(object, 'longer corrupt bytes\n');
    const seconds = Number(BigInt(before.mtimeNs) / 1_000_000_000n);
    await utimes(object, seconds, seconds);
    await install('b'.repeat(40), { 'pkg/index.js': 'original bytes\n', 'pkg/x': '1' });
    await expect(seal('b'.repeat(40))).rejects.toThrow(
      'dependency-content-object-corrupt',
    );
  });

  test('a fingerprint of a different inode never counts as the same proof', () => {
    expect(
      sameFingerprint(
        { dev: '1', ino: '2', size: '3', mode: 420, mtimeNs: '3' },
        { dev: '1', ino: '9', size: '3', mode: 420, mtimeNs: '3' },
      ),
    ).toBe(false);
  });

  test('the parallel walk returns the same shape as the tree', async () => {
    const { root, install } = await bench();
    const files: Record<string, string> = {};
    for (let index = 0; index < 300; index += 1)
      files[`p${index % 7}/d${index % 3}/f${index}`] = `${index}`;
    await install('a'.repeat(40), files);
    const topology = await dependencyTopology(
      path.join(root, 'releases', 'a'.repeat(40)),
      'node_modules',
    );
    expect(topology.files.sort()).toEqual(
      Object.keys(files)
        .map((relative) => path.join('node_modules', relative))
        .sort(),
    );
    expect(topology.directories).toHaveLength(1 + 7 + 21);
  });
});
