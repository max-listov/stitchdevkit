import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NodeReleaseHistoryPageWriterSchema } from '../src/release-history/contract.ts';
import { readPackageUses } from '../src/release-history/package-uses.ts';
import { readNodeReleases } from '../src/release-history/read.ts';

const tempRoot = temporaryRoots();

async function project(folder: string, name: string, files: Record<string, unknown>) {
  const root = path.join(folder, name, name);
  await mkdir(root, { recursive: true });
  await git(root, 'init', '--quiet');
  const identity = {
    repositoryId: `example/${name}`,
    project: name,
    policy: 'own-private',
  };
  const all = { '.passport.json': { schemaVersion: 1, identity }, ...files };
  for (const [file, content] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(
      path.join(root, file),
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  }
  return root;
}

const installed = (version: string) => ({ name: 'kit', version });

test('each project says which version of a package it asks for and which one it has', async () => {
  const folder = await tempRoot('uses-');
  const history = path.join(folder, 'history');
  const shop = await project(folder, 'shop', {
    'package.json': {
      workspaces: ['apps/*'],
      devDependencies: { kit: '^1.0.0', other: '1.0.0' },
    },
    'node_modules/kit/package.json': installed('1.4.0'),
    /* One application has a copy of its own, the other takes the one above it. */
    'apps/one/package.json': { name: 'one', dependencies: { kit: '1.2.0' } },
    'apps/one/node_modules/kit/package.json': installed('1.2.0'),
    'apps/two/package.json': { name: 'two', dependencies: { kit: 'catalog:' } },
  });
  const site = await project(folder, 'site', {
    'package.json': { dependencies: { kit: '1.4.0', '@kit/tui': '2.0.0' } },
  });
  await project(folder, 'without', { 'package.json': { dependencies: { other: '1' } } });

  const answer = await readPackageUses({
    history,
    near: [shop],
    packages: ['kit', '@kit/tui'],
  });
  expect(answer.problem).toBeNull();
  const said = answer.uses.map(
    ({ declared, directory, installed: has, package: name, project: of }) =>
      [of, path.relative(folder, directory), name, declared, has].join(' '),
  );
  expect(said.sort()).toEqual([
    'shop shop/shop kit ^1.0.0 1.4.0',
    'shop shop/shop/apps/one kit 1.2.0 1.2.0',
    'shop shop/shop/apps/two kit catalog: 1.4.0',
    'site site/site @kit/tui 2.0.0 ',
    'site site/site kit 1.4.0 ',
  ]);
  expect(answer.uses.find(({ project: of }) => of === 'site')).toMatchObject({
    repository: 'example/site',
    installed: null,
  });

  const page = await readNodeReleases({ limit: 1 }, history);
  NodeReleaseHistoryPageWriterSchema.parse({ ...page, packages: answer });

  const one = await readPackageUses({
    ...{ history, near: [shop], packages: ['kit'] },
    project: 'site',
  });
  expect(one.uses.map(({ directory }) => directory)).toEqual([site]);
});

test('a manifest nobody can read is named, and its neighbours answer', async () => {
  const folder = await tempRoot('uses-');
  const shop = await project(folder, 'shop', { 'package.json': '{ broken' });
  await project(folder, 'site', { 'package.json': { dependencies: { kit: '1.0.0' } } });
  const { problem, uses } = await readPackageUses({
    history: path.join(folder, 'history'),
    near: [shop],
    packages: ['kit'],
  });
  expect(uses.map(({ project: of }) => of)).toEqual(['site']);
  expect(problem).toContain(path.join(shop, 'package.json'));
});
