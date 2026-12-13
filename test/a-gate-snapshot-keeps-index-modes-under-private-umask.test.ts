import { expect, test } from 'bun:test';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  describeSnapshotAgreement,
  makeInstallReadable,
  takeGateSnapshot,
} from '../scripts/gate-snapshot.ts';
import { withGateUmask } from '../scripts/gate-umask.ts';
import { git } from './fixtures/git.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * A gate controller started from a root shell with a private umask (such as 0077) passes that
 * umask to `git clone`, `mkdir`, `bun install` and every stage. `bun install` then chmods declared
 * package bins to 0700 (`rwx------`), and `prepare:sdk` refuses the packed bin contract on a tree
 * that is green under umask 022. The snapshot must materialize 755 on executable files and
 * directories and 644 on non-executable files regardless of the caller's umask, without hiding a
 * bin committed without its executable bit or a lost working-tree mode.
 */

const tempRoot = temporaryRoots();

async function withUmask<T>(mask: number, action: () => Promise<T>): Promise<T> {
  const previous = process.umask(mask);
  try {
    return await action();
  } finally {
    process.umask(previous);
  }
}

async function workspaceCheckout(input: { binMode: number }): Promise<string> {
  const root = await tempRoot('gate-snapshot-umask-checkout-');
  await withUmask(0o022, async () => {
    await mkdir(path.join(root, 'pkg'));
    await writeFile(
      path.join(root, 'pkg/package.json'),
      '{"name":"fixture-pkg","version":"1.0.0","bin":{"fixture-tool":"./tool.ts"}}\n',
    );
    await writeFile(path.join(root, 'pkg/tool.ts'), '#!/usr/bin/env bun\n');
    await chmod(path.join(root, 'pkg/tool.ts'), input.binMode);
    await writeFile(
      path.join(root, 'package.json'),
      '{"name":"fixture","private":true,"workspaces":["pkg"],"dependencies":{"fixture-pkg":"workspace:*"}}\n',
    );
    await writeFile(path.join(root, '.gitignore'), 'node_modules\n');
    await writeFile(path.join(root, 'tool.sh'), '#!/bin/sh\n');
    await chmod(path.join(root, 'tool.sh'), 0o755);
    await writeFile(path.join(root, 'private-exec.sh'), '#!/bin/sh\n');
    await chmod(path.join(root, 'private-exec.sh'), 0o755);
    await writeFile(path.join(root, 'tracked.txt'), 'committed\n');
    await writeFile(path.join(root, 'private-plain.txt'), 'committed\n');
    await symlink('tracked.txt', path.join(root, 'link.txt'));
    await requireProcess([process.execPath, 'install'], root);
    await chmod(path.join(root, 'pkg/tool.ts'), input.binMode);
    await git(root, 'init', '-q', '-b', 'main');
    await git(root, 'add', '.');
    await git(
      root,
      '-c',
      'user.name=f',
      '-c',
      'user.email=f@example.invalid',
      'commit',
      '-qm',
      'base',
    );
  });
  return root;
}

test('a snapshot materialized under umask 0077 keeps 755 on executable files and directories and 644 on others', async () => {
  const root = await workspaceCheckout({ binMode: 0o755 });
  await chmod(path.join(root, 'private-exec.sh'), 0o700);
  await chmod(path.join(root, 'private-plain.txt'), 0o600);
  await writeFile(path.join(root, 'untracked.txt'), 'new\n');
  await chmod(path.join(root, 'untracked.txt'), 0o600);
  const target = path.join(await tempRoot('gate-snapshot-umask-target-'), 'tree');

  const snapshot = await withUmask(0o077, async () => {
    const result = await takeGateSnapshot({ checkout: root, target });
    expect(process.umask()).toBe(0o077);
    return result;
  });

  expect((await stat(path.join(target, 'pkg/tool.ts'))).mode & 0o777).toBe(0o755);
  expect((await stat(path.join(target, 'tool.sh'))).mode & 0o777).toBe(0o755);
  expect((await stat(path.join(target, 'private-exec.sh'))).mode & 0o777).toBe(0o755);
  expect((await stat(path.join(target, 'tracked.txt'))).mode & 0o777).toBe(0o644);
  expect((await stat(path.join(target, 'private-plain.txt'))).mode & 0o777).toBe(0o644);
  expect((await stat(path.join(target, 'untracked.txt'))).mode & 0o777).toBe(0o644);
  expect((await stat(path.join(target, 'pkg'))).mode & 0o777).toBe(0o755);
  expect((await stat(target)).mode & 0o777).toBe(0o755);
  expect((await stat(path.join(target, '.git/index'))).mode & 0o777).toBe(0o644);
  expect((await lstat(path.join(target, 'link.txt'))).isSymbolicLink()).toBeTrue();
  expect(await readlink(path.join(target, 'link.txt'))).toBe('tracked.txt');
  expect(await describeSnapshotAgreement(root, snapshot)).toContain(
    'the working tree is the snapshot this run proved',
  );
}, 120_000);

test('under umask 0077 a bin committed without its executable bit is still refused and the caller umask is restored', async () => {
  const root = await workspaceCheckout({ binMode: 0o644 });
  expect(await git(root, 'ls-files', '-s', 'pkg/tool.ts')).toStartWith('100644');
  const target = path.join(await tempRoot('gate-snapshot-umask-refusal-'), 'tree');

  await withUmask(0o077, async () => {
    await expect(takeGateSnapshot({ checkout: root, target })).rejects.toThrow(
      'gate-snapshot-install-changed-tracked: the install changed pkg/tool.ts',
    );
    expect(process.umask()).toBe(0o077);
  });
}, 120_000);

test('under umask 0077 an unstaged lost executable bit stays non-executable in the snapshot', async () => {
  const root = await workspaceCheckout({ binMode: 0o755 });
  await chmod(path.join(root, 'tool.sh'), 0o644);
  const target = path.join(await tempRoot('gate-snapshot-umask-lost-exec-'), 'tree');

  const snapshot = await withUmask(0o077, () =>
    takeGateSnapshot({ checkout: root, target }),
  );

  expect((await stat(path.join(target, 'tool.sh'))).mode & 0o777).toBe(0o644);
  expect(await describeSnapshotAgreement(root, snapshot)).toContain(
    'the working tree is the snapshot this run proved',
  );
}, 120_000);

test('the gate controller hands child stages umask 022 even when started under umask 0077', async () => {
  /* The controller's entry point is the one wrapped in the gate umask. */
  const controller = await readFile(
    path.join(import.meta.dir, '..', 'scripts/gates.ts'),
    'utf8',
  );
  expect(controller).toMatch(/withGateUmask\(\s*\(\)\s*=>\s*enterGateRun\(/);

  const cwd = await tempRoot('gate-controller-umask-');
  const readChildUmask = () =>
    requireProcess(
      [process.execPath, '-e', 'console.log(process.umask().toString(8))'],
      cwd,
    );

  await withUmask(0o077, async () => {
    /* Negative control: outside the controller, a child inherits the caller's private umask. */
    expect(await readChildUmask()).toBe('77');

    let childUmask = '';
    const code = await withGateUmask(async () => {
      childUmask = await readChildUmask();
      return 0;
    });

    expect(code).toBe(0);
    expect(childUmask).toBe('22');
    expect(process.umask()).toBe(0o077);
  });
}, 60_000);

/*
 * `bun install --backend=copyfile` keeps the mode a file has in Bun's package cache, whatever the
 * umask: a cache filled under 077 gave the snapshot's `node_modules` files at 600, and a unit of the
 * native lane running without root could not load a dependency of Next.js.
 */
test('an install copied from a private package cache is made readable without changing an executable bit', async () => {
  const target = await tempRoot('gate-snapshot-install-readable-');
  const pkg = path.join(target, 'node_modules/.bun/dep@1.0.0/node_modules/dep');
  await withUmask(0o077, async () => {
    await mkdir(pkg, { recursive: true });
    await writeFile(path.join(pkg, 'index.js'), 'export {};\n');
    await writeFile(path.join(pkg, 'bin.js'), '#!/usr/bin/env node\n');
    await chmod(path.join(pkg, 'bin.js'), 0o700);
  });
  await writeFile(path.join(target, 'tracked.txt'), 'committed\n');
  await chmod(path.join(target, 'tracked.txt'), 0o644);
  expect((await stat(path.join(pkg, 'index.js'))).mode & 0o777).toBe(0o600);

  await makeInstallReadable(target);

  expect((await stat(pkg)).mode & 0o777).toBe(0o755);
  expect((await stat(path.join(pkg, 'index.js'))).mode & 0o777).toBe(0o644);
  expect((await stat(path.join(pkg, 'bin.js'))).mode & 0o777).toBe(0o755);
  expect((await stat(path.join(target, 'tracked.txt'))).mode & 0o777).toBe(0o644);
});
