import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { absentPath, temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { BatchLandError, BatchLandManifestSchema } from '../src/batch-land/contract.ts';
import { prepareBatchLandManifest } from '../src/batch-land/prepare.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import { writeBatchTree } from './fixtures/batch-land-helpers.ts';

const temp = temporaryRoots();

describe('batch-land contract validation', () => {
  test('rejects invalid relative paths, duplicates, prefix collisions and APFS case collisions', () => {
    const digest = sha256Hex('content');
    const badPaths = [
      '',
      '/leading.ts',
      'trailing/',
      '.',
      '..',
      'a/../b.ts',
      'a/./b.ts',
      'a//b.ts',
      'a\\b.ts',
      'a\0b.ts',
      '.git/config',
      'nested/.GIT/HEAD',
    ];
    for (const badPath of badPaths) {
      const parsed = BatchLandManifestSchema.safeParse({
        schema: 'batch-land-manifest/v1',
        replace: [],
        add: [{ path: badPath }],
        remove: [],
      });
      expect(parsed.success, `expected "${badPath}" to fail`).toBe(false);
    }

    expect(
      BatchLandManifestSchema.safeParse({
        schema: 'batch-land-manifest/v1',
        replace: [{ path: 'src/a.ts', expectedSha256: digest }],
        add: [{ path: 'src/a.ts' }],
        remove: [],
      }).success,
    ).toBe(false);

    expect(
      BatchLandManifestSchema.safeParse({
        schema: 'batch-land-manifest/v1',
        replace: [],
        add: [{ path: 'a/b' }, { path: 'a/b/c.ts' }],
        remove: [],
      }).success,
    ).toBe(false);

    expect(
      BatchLandManifestSchema.safeParse({
        schema: 'batch-land-manifest/v1',
        replace: [],
        add: [{ path: 'src/foo.ts' }],
        remove: [{ path: 'src/Foo.ts', expectedSha256: digest }],
      }).success,
    ).toBe(false);

    expect(
      BatchLandManifestSchema.safeParse({
        schema: 'batch-land-manifest/v1',
        replace: [{ path: 'src/foo.ts', expectedSha256: digest }],
        add: [],
        remove: [{ path: 'src/FOO.ts', expectedSha256: digest }],
      }).success,
    ).toBe(false);

    expect(
      BatchLandManifestSchema.safeParse({
        schema: 'batch-land-manifest/v1',
        replace: [],
        add: [],
        remove: [],
        observers: [{ kind: 'http', url: 'ftp://127.0.0.1/file' }],
      }).success,
    ).toBe(false);

    expect(
      BatchLandManifestSchema.safeParse({
        schema: 'batch-land-manifest/v1',
        replace: [],
        add: [],
        remove: [],
        observers: [{ kind: 'command', argv: [] }],
      }).success,
    ).toBe(false);
  });
});

describe('prepareBatchLandManifest', () => {
  test('diffs staged tree against checkout, skips unchanged files and captures remove hashes', async () => {
    const checkoutRoot = await temp('batch-prep-checkout-');
    const stagedRoot = await temp('batch-prep-staged-');

    await writeBatchTree(checkoutRoot, {
      'src/same.ts': 'export const same = 1;\n',
      'src/changed.ts': 'export const value = 1;\n',
      'src/obsolete.ts': 'export const gone = true;\n',
    });
    await writeBatchTree(stagedRoot, {
      'src/same.ts': 'export const same = 1;\n',
      'src/changed.ts': 'export const value = 2;\n',
      'src/added.ts': 'export const fresh = 3;\n',
    });

    const prepared = await prepareBatchLandManifest({
      checkoutRoot,
      stagedRoot,
      remove: ['src/obsolete.ts'],
      observers: [{ kind: 'http', url: 'http://127.0.0.1:4173/health', expect: ['ok'] }],
    });

    expect(prepared.unchanged).toEqual(['src/same.ts']);
    expect(prepared.manifest.replace).toEqual([
      {
        path: 'src/changed.ts',
        expectedSha256: sha256Hex('export const value = 1;\n'),
        sourceSha256: sha256Hex('export const value = 2;\n'),
      },
    ]);
    expect(prepared.manifest.add).toEqual([
      {
        path: 'src/added.ts',
        sourceSha256: sha256Hex('export const fresh = 3;\n'),
      },
    ]);
    expect(prepared.manifest.remove).toEqual([
      {
        path: 'src/obsolete.ts',
        expectedSha256: sha256Hex('export const gone = true;\n'),
      },
    ]);
    expect(prepared.manifest.observers).toHaveLength(1);

    const subset = await prepareBatchLandManifest({
      checkoutRoot,
      stagedRoot,
      paths: ['src/added.ts'],
    });
    expect(subset.manifest.add.map((entry) => entry.path)).toEqual(['src/added.ts']);
    expect(subset.manifest.replace).toEqual([]);
  });

  test('refuses overlapping roots, missing roots, symlinks, .git and colliding remove paths', async () => {
    const root = await temp('batch-prep-guards-');
    const checkoutRoot = path.join(root, 'checkout');
    const nestedStaged = path.join(checkoutRoot, 'staged');
    const stagedRoot = path.join(root, 'staged');
    await mkdir(nestedStaged, { recursive: true });
    await mkdir(stagedRoot, { recursive: true });

    await expect(
      prepareBatchLandManifest({ checkoutRoot, stagedRoot: checkoutRoot }),
    ).rejects.toThrow(BatchLandError);
    await expect(
      prepareBatchLandManifest({ checkoutRoot, stagedRoot: nestedStaged }),
    ).rejects.toThrow(BatchLandError);
    await expect(
      prepareBatchLandManifest({
        checkoutRoot: absentPath(root, 'missing-checkout'),
        stagedRoot,
      }),
    ).rejects.toThrow(BatchLandError);

    await writeBatchTree(stagedRoot, { 'src/a.ts': 'export const a = 1;\n' });
    await writeBatchTree(checkoutRoot, { 'src/A.ts': 'export const a = 0;\n' });
    await expect(
      prepareBatchLandManifest({ checkoutRoot, stagedRoot, remove: ['src/A.ts'] }),
    ).rejects.toThrow(BatchLandError);

    await symlink(
      path.join(stagedRoot, 'src/a.ts'),
      path.join(stagedRoot, 'src/link.ts'),
    );
    await expect(prepareBatchLandManifest({ checkoutRoot, stagedRoot })).rejects.toThrow(
      BatchLandError,
    );

    const gitStaged = await temp('batch-prep-git-');
    await writeBatchTree(gitStaged, { '.git/HEAD': 'ref: refs/heads/main\n' });
    await expect(
      prepareBatchLandManifest({ checkoutRoot, stagedRoot: gitStaged }),
    ).rejects.toThrow(BatchLandError);

    const invalidObsStaged = await temp('batch-prep-obs-');
    await expect(
      prepareBatchLandManifest({
        checkoutRoot,
        stagedRoot: invalidObsStaged,
        observers: [{ kind: 'http', url: 'not-a-url' }],
      }),
    ).rejects.toThrow(BatchLandError);

    // Empty root, file-as-root, invalid/duplicate/missing explicit paths, live symlink, broken symlink and bad remove targets.
    const fileAsRoot = path.join(root, 'not-a-dir');
    await writeFile(fileAsRoot, 'file\n');
    await expect(
      prepareBatchLandManifest({ checkoutRoot: '', stagedRoot: invalidObsStaged }),
    ).rejects.toThrow(BatchLandError);
    await expect(
      prepareBatchLandManifest({
        checkoutRoot: fileAsRoot,
        stagedRoot: invalidObsStaged,
      }),
    ).rejects.toThrow(BatchLandError);
    await expect(
      prepareBatchLandManifest({
        checkoutRoot,
        stagedRoot: invalidObsStaged,
        paths: ['../escape.ts'],
      }),
    ).rejects.toThrow(BatchLandError);
    await expect(
      prepareBatchLandManifest({
        checkoutRoot,
        stagedRoot: invalidObsStaged,
        paths: ['a.ts', 'a.ts'],
      }),
    ).rejects.toThrow(BatchLandError);
    await expect(
      prepareBatchLandManifest({
        checkoutRoot,
        stagedRoot: invalidObsStaged,
        paths: ['does-not-exist.ts'],
      }),
    ).rejects.toThrow(BatchLandError);

    const cleanStaged = await temp('batch-prep-clean-staged-');
    await writeBatchTree(cleanStaged, {
      'src/live-link.ts': 'export const x = 1;\n',
      'src/broken-target.ts': 'export const y = 1;\n',
      'dir-link/child.ts': 'export const z = 1;\n',
    });
    const edgeCheckout = await temp('batch-prep-edge-checkout-');
    await writeBatchTree(edgeCheckout, { 'src/real.ts': 'export const r = 1;\n' });
    await mkdir(path.join(edgeCheckout, 'dir-real'), { recursive: true });
    await symlink(
      path.join(edgeCheckout, 'src/real.ts'),
      path.join(edgeCheckout, 'src/live-link.ts'),
    );
    await symlink(
      absentPath(edgeCheckout, 'dangling-dest'),
      path.join(edgeCheckout, 'src/broken-target.ts'),
    );
    await symlink(
      path.join(edgeCheckout, 'dir-real'),
      path.join(edgeCheckout, 'dir-link'),
    );

    await expect(
      prepareBatchLandManifest({
        checkoutRoot: edgeCheckout,
        stagedRoot: cleanStaged,
        paths: ['src/live-link.ts'],
      }),
    ).rejects.toThrow(BatchLandError);
    await expect(
      prepareBatchLandManifest({
        checkoutRoot: edgeCheckout,
        stagedRoot: cleanStaged,
        paths: ['src/broken-target.ts'],
      }),
    ).rejects.toThrow(BatchLandError);
    await expect(
      prepareBatchLandManifest({
        checkoutRoot: edgeCheckout,
        stagedRoot: cleanStaged,
        paths: ['dir-link/child.ts'],
      }),
    ).rejects.toThrow(BatchLandError);
    await expect(
      prepareBatchLandManifest({
        checkoutRoot: edgeCheckout,
        stagedRoot: invalidObsStaged,
        remove: ['missing-remove.ts'],
      }),
    ).rejects.toThrow(BatchLandError);
    await expect(
      prepareBatchLandManifest({
        checkoutRoot: edgeCheckout,
        stagedRoot: invalidObsStaged,
        remove: ['dir-real'],
      }),
    ).rejects.toThrow(BatchLandError);
  });
});
