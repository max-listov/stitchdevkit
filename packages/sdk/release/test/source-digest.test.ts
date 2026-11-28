import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sourceDigest } from './fixtures/source-digest.ts';

const tempRoot = temporaryRoots();

async function tree(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-source-digest-');
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return root;
}

/**
 * The name of a cached build has to be what it was built from.
 *
 * Two fixtures cache an expensive build so one run does not repeat it, and both
 * used to decide freshness by comparing modification times. That is not the
 * content: `git checkout` writes an old file with a new timestamp and a copied
 * tree writes new files with old ones, so a timestamp-keyed cache is one that
 * is *usually* right — and when it is wrong it silently tests code that no
 * longer exists.
 */
describe('a cached build is named after what it was built from', () => {
  test('the same sources give the same name, whatever the clock says', async () => {
    const left = await tree({ 'index.ts': 'export const a = 1;\n' });
    const right = await tree({ 'index.ts': 'export const a = 1;\n' });
    /* A timestamp far in the past, which a modification-time check would read
     * as stale while the bytes are identical. */
    const ancient = new Date(1_000_000_000_000);
    await utimes(path.join(right, 'index.ts'), ancient, ancient);

    expect(await sourceDigest(right)).toBe(await sourceDigest(left));
  });

  test('an edited source gives a different name', async () => {
    const before = await tree({ 'index.ts': 'export const a = 1;\n' });
    const after = await tree({ 'index.ts': 'export const a = 2;\n' });

    expect(await sourceDigest(after)).not.toBe(await sourceDigest(before));
  });

  /* Moving a file changes the program, so it has to change the name. */
  test('the same bytes at another path give a different name', async () => {
    const here = await tree({ 'index.ts': 'export const a = 1;\n' });
    const there = await tree({ 'engine/index.ts': 'export const a = 1;\n' });

    expect(await sourceDigest(there)).not.toBe(await sourceDigest(here));
  });

  test('a file added anywhere in the tree changes the name', async () => {
    const one = await tree({ 'index.ts': 'export const a = 1;\n' });
    const two = await tree({
      'index.ts': 'export const a = 1;\n',
      'nested/helper.ts': 'export const b = 2;\n',
    });

    expect(await sourceDigest(two)).not.toBe(await sourceDigest(one));
  });

  test('compiled JavaScript bridges are part of the source identity', async () => {
    const before = await tree({ 'bridge.js': 'export const value = 1;' });
    const after = await tree({ 'bridge.js': 'export const value = 2;' });
    expect(await sourceDigest(before)).not.toBe(await sourceDigest(after));
  });

  test('a package version, dependency lock or sibling source invalidates a compiled workspace cache', async () => {
    const files = {
      'package.json': '{"workspaces":["packages/*"]}',
      'bun.lock': 'dependency-bytes-v1',
      'packages/sdk/release/src/index.ts': 'export const value = 1;',
      'packages/sdk/package.json': JSON.stringify({
        version: '1.0.0',
        files: ['release/src', 'src', 'quality/src', 'release/vendor'],
      }),
      'packages/sdk/src/index.ts': 'export const value = 2;',
      'packages/sdk/quality/src/policy.ts': 'export const policy = 1;',
      'packages/sdk/release/vendor/client/entry.js': 'export const value = 3;',
    };
    const before = await tree(files);
    const baseline = await sourceDigest(path.join(before, 'packages/sdk/release/src'));
    const mutations: Array<keyof typeof files> = [
      'packages/sdk/package.json',
      'packages/sdk/src/index.ts',
      'packages/sdk/quality/src/policy.ts',
      'packages/sdk/release/vendor/client/entry.js',
      'bun.lock',
    ];
    for (const file of mutations) {
      const changed =
        file === 'packages/sdk/package.json'
          ? files[file].replace('1.0.0', '2.0.0')
          : `${files[file]} changed`;
      const after = await tree({ ...files, [file]: changed });
      expect(await sourceDigest(path.join(after, 'packages/sdk/release/src'))).not.toBe(
        baseline,
      );
    }
    const identical = await tree(files);
    expect(await sourceDigest(path.join(identical, 'packages/sdk/release/src'))).toBe(
      baseline,
    );
  });

  test('parallel test scratch outside declared publication inputs never changes the cache key', async () => {
    const files = {
      'package.json': '{"workspaces":["packages/*"]}',
      'bun.lock': 'stable dependencies',
      'packages/sdk/package.json': JSON.stringify({
        files: ['release/src', 'quality/src'],
      }),
      'packages/sdk/release/src/index.ts': 'export const release = 1;',
      'packages/sdk/quality/src/policy.ts': 'export const policy = 1;',
    };
    const before = await tree(files);
    const after = await tree({
      ...files,
      'packages/sdk/quality/.quality-fixture-transient/fixture.tsx':
        'export const temporaryPolicy = 99;',
      'packages/sdk/quality/test/temporary-state.json': '{"temporary":true}',
    });
    expect(await sourceDigest(path.join(after, 'packages/sdk/release/src'))).toBe(
      await sourceDigest(path.join(before, 'packages/sdk/release/src')),
    );
  });

  test('a missing declared input refuses instead of creating a partial cache key', async () => {
    const root = await tree({
      'packages/sdk/package.json': JSON.stringify({ files: ['src', 'missing/src'] }),
      'packages/sdk/src/index.ts': 'export const value = 1;',
    });
    await expect(sourceDigest(path.join(root, 'packages/sdk/src'))).rejects.toThrow(
      'ENOENT',
    );
  });

  test.each(['ancestor', 'descendant'])(
    'a published %s symlink refuses instead of omitting or hashing foreign input',
    async (position) => {
      const root = await tree({
        'packages/sdk/package.json': JSON.stringify({
          files: ['src', 'quality/vendor'],
        }),
        'packages/sdk/src/index.ts': 'export const value = 1;',
        'foreign/vendor/entry.js': 'export const foreign = true;',
      });
      const quality = path.join(root, 'packages/sdk/quality');
      if (position === 'ancestor') await symlink(path.join(root, 'foreign'), quality);
      else {
        await mkdir(path.join(quality, 'vendor'), { recursive: true });
        await symlink(
          path.join(root, 'foreign/vendor/entry.js'),
          path.join(quality, 'vendor/entry.js'),
        );
      }
      await expect(sourceDigest(path.join(root, 'packages/sdk/src'))).rejects.toThrow(
        'compiled-source-not-regular',
      );
    },
  );
});
