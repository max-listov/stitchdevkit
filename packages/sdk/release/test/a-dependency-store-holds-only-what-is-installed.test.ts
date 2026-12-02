import { expect, test } from 'bun:test';
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { pruneDependencyStore } from '../src/consumer-update/dependency-store.ts';

const tempRoot = temporaryRoots();

/** One store entry: `<store>/<entry>/node_modules/<package>` and the links it holds to its dependencies. */
async function entry(
  root: string,
  name: string,
  packageName: string,
  dependencies: Record<string, string> = {},
): Promise<void> {
  const modules = path.join(root, 'node_modules/.bun', name, 'node_modules');
  await mkdir(path.join(modules, packageName), { recursive: true });
  await writeFile(path.join(modules, packageName, 'index.js'), '');
  for (const [dependency, target] of Object.entries(dependencies)) {
    await mkdir(path.dirname(path.join(modules, dependency)), { recursive: true });
    await symlink(
      path.relative(
        path.dirname(path.join(modules, dependency)),
        path.join(root, 'node_modules/.bun', target, 'node_modules', dependency),
      ),
      path.join(modules, dependency),
    );
  }
}

async function project(): Promise<string> {
  const root = await tempRoot('dependency-store-');
  await entry(root, 'app-lib@2.0.0', 'app-lib', {
    '@scope/helper': '@scope+helper@1.1.0+0123456789abcdef',
  });
  await entry(root, '@scope+helper@1.1.0+0123456789abcdef', '@scope/helper');
  /* Left by earlier installs: the version before, and the helper only it used. */
  await entry(root, 'app-lib@1.0.0', 'app-lib', {
    '@scope/helper': '@scope+helper@1.0.0',
  });
  await entry(root, '@scope+helper@1.0.0', '@scope/helper');
  /* A source the lockfile writes in another form: installed, so a link reaches it. */
  await entry(root, 'from-git@github+owner+repo+abc123', 'from-git');
  /* Named by the lockfile and linked by nothing: kept by its name alone. */
  await entry(root, 'workspace-only@3.0.0', 'workspace-only');
  /* Installed only by a workspace package, from a source the lockfile writes in another form. */
  await entry(root, 'tool@file+..+tool.tgz', 'tool');
  await mkdir(path.join(root, 'packages/app/node_modules'), { recursive: true });
  await symlink(
    path.join(root, 'node_modules/.bun/tool@file+..+tool.tgz/node_modules/tool'),
    path.join(root, 'packages/app/node_modules/tool'),
  );
  await mkdir(path.join(root, 'node_modules/.bun/node_modules'), { recursive: true });
  for (const [name, target] of Object.entries({
    'app-lib': 'app-lib@2.0.0',
    'from-git': 'from-git@github+owner+repo+abc123',
  }))
    await symlink(
      path.join('.bun', target, 'node_modules', name),
      path.join(root, 'node_modules', name),
    );
  await writeFile(
    path.join(root, 'bun.lock'),
    JSON.stringify({
      packages: {
        'app-lib': ['app-lib@2.0.0', '', {}, 'sha512-a'],
        '@scope/helper': ['@scope/helper@1.1.0', '', {}, 'sha512-b'],
        'workspace-only': ['workspace-only@3.0.0', '', {}, 'sha512-c'],
      },
    }),
  );
  return root;
}

const stored = async (root: string) =>
  (await readdir(path.join(root, 'node_modules/.bun'))).sort();

/*
 * The isolated linker never removes a version: after an update both stay. An entry goes only when
 * the lockfile does not name it and no link reaches it.
 */
test('versions the lockfile no longer names and no link reaches are removed, and nothing else', async () => {
  const root = await project();
  const before = await stored(root);
  const check = await pruneDependencyStore({ root, check: true });
  expect(check).toEqual({
    root,
    kept: 5,
    removed: ['@scope+helper@1.0.0', 'app-lib@1.0.0'],
    applied: false,
    skipped: null,
  });
  /* A check removes nothing. */
  expect(await stored(root)).toEqual(before);

  const pruned = await pruneDependencyStore({ root });
  expect(pruned).toEqual({ ...check, applied: true });
  expect(await stored(root)).toEqual([
    '@scope+helper@1.1.0+0123456789abcdef',
    'app-lib@2.0.0',
    'from-git@github+owner+repo+abc123',
    'node_modules',
    'tool@file+..+tool.tgz',
    'workspace-only@3.0.0',
  ]);
  /* A second run finds nothing to remove. */
  expect((await pruneDependencyStore({ root })).removed).toEqual([]);
});

test('a project without an isolated store or without a lockfile is left alone', async () => {
  const bare = await tempRoot('dependency-store-bare-');
  expect(await pruneDependencyStore({ root: bare })).toMatchObject({
    skipped: 'no-store',
    removed: [],
  });
  const unlocked = await tempRoot('dependency-store-unlocked-');
  await entry(unlocked, 'app-lib@1.0.0', 'app-lib');
  /* Without a lockfile nothing says what is installed: every entry would read as history. */
  expect(await pruneDependencyStore({ root: unlocked })).toMatchObject({
    skipped: 'no-lockfile',
    removed: [],
  });
  expect(await stored(unlocked)).toEqual(['app-lib@1.0.0']);
});
