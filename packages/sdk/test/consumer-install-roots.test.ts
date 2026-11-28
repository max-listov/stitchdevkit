import { expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { resolveConsumerInstallRoots } from '../src/consumer-install-roots.ts';

const tempRoot = temporaryRoots();

async function fixture(workspaces: unknown) {
  const root = await tempRoot('install-boundary-');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ workspaces }));
  for (const name of ['packages/backend', 'packages/excluded', 'scripts/release']) {
    await mkdir(path.join(root, name), { recursive: true });
    await writeFile(
      path.join(root, name, 'package.json'),
      JSON.stringify({ name: name.replaceAll('/', '-') }),
    );
  }
  return root;
}

for (const workspaces of [
  ['packages/*', '!packages/excluded'],
  { packages: ['packages/backend'] },
]) {
  test('workspace membership resolves shared roots without inventing locks', async () => {
    const root = await fixture(workspaces);
    const result = await resolveConsumerInstallRoots(root, [
      'package.json',
      'packages/backend/package.json',
      'scripts/release/package.json',
      'packages/excluded/package.json',
    ]);
    expect(result.roots).toEqual([
      root,
      path.join(root, 'scripts/release'),
      path.join(root, 'packages/excluded'),
    ]);
    expect(
      result.packageRoots.get(path.join(root, 'packages/backend/package.json')),
    ).toBe(root);
    expect(result.manifests).toContain(path.join(root, 'scripts/package.json'));
  });
}

test('an unrelated ancestor lock never makes an independent package a workspace', async () => {
  const root = await fixture(['packages/*']);
  await writeFile(path.join(root, 'bun.lock'), '{}');
  const result = await resolveConsumerInstallRoots(root, [
    'scripts/release/package.json',
  ]);
  expect(result.roots).toEqual([path.join(root, 'scripts/release')]);
});

test('workspace topology refuses paths outside the consumer, including symlinks', async () => {
  const root = await fixture(['packages/*']);
  await expect(resolveConsumerInstallRoots(root, ['../package.json'])).rejects.toThrow(
    'escapes consumer root',
  );
  const outside = await fixture([]);
  await symlink(outside, path.join(root, 'linked'));
  await expect(
    resolveConsumerInstallRoots(root, ['linked/package.json']),
  ).rejects.toThrow('symlink');
});
