import { expect, test } from 'bun:test';
import { mkdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineWorkspacePrepareCache } from '../src/build/workspace-prepare-cache.ts';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('workspace-prepare-');
  for (const folder of ['', 'packages/api', 'packages/db', 'scripts/release']) {
    await mkdir(path.join(root, folder), { recursive: true });
    await Bun.write(
      path.join(root, folder, 'package.json'),
      JSON.stringify(folder === '' ? { workspaces: ['packages/*'] } : {}),
    );
  }
  await Bun.write(path.join(root, 'bun.lock'), 'root lock');
  await Bun.write(path.join(root, 'scripts/release/bun.lock'), 'isolated lock');
  await Bun.write(path.join(root, 'packages/db/schema.prisma'), 'schema');
  return { root, id: 'dependencies', statePath: 'build-cache/prepare' };
}
test('workspace topology and explicit generators replace repeated prepare-cache lists', async () => {
  const input = await fixture();
  const cache = await defineWorkspacePrepareCache({
    ...input,
    isolatedRoots: ['scripts/release'],
    generatedInputs: ['packages/db/schema.prisma'],
    generatedOutputs: ['packages/db/generated'],
  });
  expect(cache.keyFiles).toEqual([
    'bun.lock',
    'package.json',
    'packages/api/package.json',
    'packages/db/package.json',
    'packages/db/schema.prisma',
    'scripts/release/bun.lock',
    'scripts/release/package.json',
  ]);
  expect(cache.candidatePaths).toEqual([
    'node_modules',
    'packages/api/node_modules',
    'packages/db/generated',
    'packages/db/node_modules',
    'scripts/release/node_modules',
  ]);
  await mkdir(path.join(input.root, 'packages/frontend'));
  await Bun.write(path.join(input.root, 'packages/frontend/package.json'), '{}');
  expect((await defineWorkspacePrepareCache(input)).keyFiles).toContain(
    'packages/frontend/package.json',
  );
});
test('unsafe roots, missing isolated locks and escaping manifests are refused', async () => {
  const input = await fixture();
  await expect(
    defineWorkspacePrepareCache({ ...input, isolatedRoots: ['../escape'] }),
  ).rejects.toThrow();
  await expect(
    defineWorkspacePrepareCache({ ...input, isolatedRoots: ['packages/api'] }),
  ).rejects.toThrow('ENOENT');
  const outside = await fixture();
  await rm(path.join(input.root, 'package.json'));
  await symlink(
    path.join(outside.root, 'package.json'),
    path.join(input.root, 'package.json'),
  );
  await expect(defineWorkspacePrepareCache(input)).rejects.toThrow(
    'workspace-path-outside-root',
  );
});
