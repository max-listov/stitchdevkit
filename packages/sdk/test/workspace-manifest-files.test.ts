import { expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { workspaceManifestFiles } from '../src/consumer-install-roots.ts';

const tempRoot = temporaryRoots();

async function member(root: string, relative: string, name: string) {
  await mkdir(path.join(root, relative), { recursive: true });
  await writeFile(path.join(root, relative, 'package.json'), JSON.stringify({ name }));
}

async function workspace(workspaces: readonly string[]) {
  const root = await tempRoot('workspace-manifests-');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ workspaces }));
  return root;
}

test('a symlink file beside the members is no member and never makes the plan throw', async () => {
  const root = await workspace(['packages/*']);
  await member(root, 'packages/app', 'app');
  await writeFile(path.join(root, 'shared.json'), '{}');
  await symlink('../shared.json', path.join(root, 'packages/shared.json'));
  expect(await workspaceManifestFiles(root)).toEqual([
    path.join(root, 'packages/app/package.json'),
  ]);
});

test('a member that is a symlink to a directory inside the root is skipped, not refused', async () => {
  const root = await workspace(['packages/*']);
  await member(root, 'packages/app', 'app');
  await member(root, 'apps/v2', 'v2');
  await symlink('../apps/v2', path.join(root, 'packages/current'));
  expect(await workspaceManifestFiles(root)).toEqual([
    path.join(root, 'packages/app/package.json'),
  ]);
});

test('a double-star pattern reaches nested members across an internal symlink', async () => {
  const root = await workspace(['packages/**']);
  await member(root, 'packages/app', 'app');
  await member(root, 'packages/group/inner', 'inner');
  await member(root, 'packages/app/node_modules/dep', 'dep');
  await mkdir(path.join(root, 'shared'), { recursive: true });
  await symlink('../../shared', path.join(root, 'packages/app/shared'));
  expect(await workspaceManifestFiles(root)).toEqual([
    path.join(root, 'packages/app/package.json'),
    path.join(root, 'packages/group/inner/package.json'),
  ]);
});
