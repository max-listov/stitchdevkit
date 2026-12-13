import { expect, test } from 'bun:test';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { describeSnapshotAgreement, takeGateSnapshot } from '../scripts/gate-snapshot.ts';
import { git } from './fixtures/git.ts';
import { startPackageRegistry } from './fixtures/package-registry.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * The gates prove a copy of the checkout taken when they start, so the checkout may change while
 * they run. The copy must be what the gates read in the checkout itself: every tracked and
 * untracked file that is not ignored, modes and links as they are, and the same index.
 */

const tempRoot = temporaryRoots();

async function checkout(): Promise<string> {
  const root = await tempRoot('gate-snapshot-checkout-');
  /* A workspace, as the repository is: its link must name the copy's package after the install. */
  await mkdir(path.join(root, 'pkg'));
  await writeFile(
    path.join(root, 'pkg/package.json'),
    '{"name":"fixture-pkg","version":"1.0.0"}\n',
  );
  await writeFile(
    path.join(root, 'package.json'),
    '{"name":"fixture","private":true,"workspaces":["pkg"],"dependencies":{"fixture-pkg":"workspace:*"}}\n',
  );
  await requireProcess([process.execPath, 'install'], root);
  await writeFile(path.join(root, '.gitignore'), 'ignored.txt\nnode_modules\n');
  await writeFile(path.join(root, 'tracked.txt'), 'committed\n');
  await writeFile(path.join(root, 'removed.txt'), 'committed\n');
  await writeFile(path.join(root, 'tool.sh'), '#!/bin/sh\n');
  await chmod(path.join(root, 'tool.sh'), 0o755);
  await symlink('tracked.txt', path.join(root, 'link.txt'));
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
  /* Staged, unstaged, untracked, ignored and deleted, all at once. */
  await writeFile(path.join(root, 'tracked.txt'), 'staged\n');
  await git(root, 'add', 'tracked.txt');
  await writeFile(path.join(root, 'tracked.txt'), 'working\n');
  await writeFile(path.join(root, 'new.txt'), 'untracked\n');
  await writeFile(path.join(root, 'ignored.txt'), 'ignored\n');
  await rm(path.join(root, 'removed.txt'));
  return root;
}

test('the snapshot holds what the gates read in the checkout, and nothing else', async () => {
  const root = await checkout();
  const target = path.join(await tempRoot('gate-snapshot-target-'), 'tree');
  const snapshot = await takeGateSnapshot({ checkout: root, target });
  expect(await readFile(path.join(target, 'tracked.txt'), 'utf8')).toBe('working\n');
  expect(await readFile(path.join(target, 'new.txt'), 'utf8')).toBe('untracked\n');
  expect(await Bun.file(path.join(target, 'ignored.txt')).exists()).toBeFalse();
  expect(await Bun.file(path.join(target, 'removed.txt')).exists()).toBeFalse();
  expect((await stat(path.join(target, 'tool.sh'))).mode & 0o777).toBe(0o755);
  expect((await lstat(path.join(target, 'link.txt'))).isSymbolicLink()).toBeTrue();
  expect(await readlink(path.join(target, 'link.txt'))).toBe('tracked.txt');
  /* The index is the checkout's: the staged content and the status read the same. */
  expect(await git(target, 'show', ':tracked.txt')).toBe('staged');
  expect(await git(target, 'status', '--porcelain')).toBe(
    await git(root, 'status', '--porcelain'),
  );
  /* Dependencies are the copy's own: its workspace link names the copy's package, not the checkout's. */
  expect(await realpath(path.join(target, 'node_modules/fixture-pkg'))).toBe(
    await realpath(path.join(target, 'pkg')),
  );
  expect(await describeSnapshotAgreement(root, snapshot)).toContain(
    'the working tree is the snapshot this run proved',
  );
  /* An edit to the checkout after the snapshot is named, and the snapshot is untouched. */
  await writeFile(path.join(root, 'tracked.txt'), 'edited while the gates ran\n');
  expect(await describeSnapshotAgreement(root, snapshot)).toContain(
    'the working tree changed while the gates ran',
  );
  expect(await readFile(path.join(target, 'tracked.txt'), 'utf8')).toBe('working\n');
}, 120_000);

/*
 * The snapshot's dependencies are its own files. Linked from Bun's cache they would share its
 * inodes, and the mode another install gives a cached bin, or the owner the gate account takes,
 * would reach into the snapshot (and back into the cache) while the run reads it.
 */
test('the snapshot installs copies of the cached files, so a later install elsewhere cannot change them', async () => {
  const work = await tempRoot('gate-snapshot-cache-');
  const source = path.join(work, 'tool-pkg');
  await mkdir(path.join(source, 'bin'), { recursive: true });
  await writeFile(
    path.join(source, 'package.json'),
    '{"name":"fixture-tool","version":"1.0.0","bin":{"fixture-tool":"bin/tool.js"}}\n',
  );
  await writeFile(path.join(source, 'bin/tool.js'), '#!/usr/bin/env bun\n');
  await chmod(path.join(source, 'bin/tool.js'), 0o755);
  await requireProcess([process.execPath, 'pm', 'pack', '--destination', work], source);
  const registry = await startPackageRegistry({
    archives: [
      {
        archivePath: path.join(work, 'fixture-tool-1.0.0.tgz'),
        name: 'fixture-tool',
        version: '1.0.0',
      },
    ],
    upstream: null,
  });
  try {
    const root = path.join(work, 'checkout');
    const cache = path.join(work, 'bun-cache');
    await mkdir(root);
    await writeFile(
      path.join(root, 'bunfig.toml'),
      `[install]\nregistry = "${registry.url}/"\n\n[install.cache]\ndir = "${cache}"\n`,
    );
    await writeFile(
      path.join(root, 'package.json'),
      '{"name":"fixture","private":true,"dependencies":{"fixture-tool":"1.0.0"}}\n',
    );
    await writeFile(path.join(root, '.gitignore'), 'node_modules\n');
    await requireProcess([process.execPath, 'install'], root);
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
    const target = path.join(await tempRoot('gate-snapshot-cache-target-'), 'tree');
    await takeGateSnapshot({ checkout: root, target });
    const installed = path.join(target, 'node_modules/fixture-tool/bin/tool.js');
    expect((await stat(installed)).nlink).toBe(1);
    expect((await stat(installed)).mode & 0o777).toBe(0o755);
    /* Another install under a private umask gives the cached bin its mode: the snapshot keeps its own. */
    /* The cache the install used: the run's own when the environment names one, else bunfig's. */
    const used = (await requireProcess([process.execPath, 'pm', 'cache'], root)).trim();
    const cached = (
      await Array.fromAsync(new Bun.Glob('fixture-tool@1.0.0*/bin/tool.js').scan(used))
    ).map((entry) => path.join(used, entry));
    expect(cached).toHaveLength(1);
    for (const entry of cached) await chmod(entry, 0o700);
    expect((await stat(installed)).mode & 0o777).toBe(0o755);
  } finally {
    registry.close();
  }
}, 120_000);

/*
 * Bytes alone are not the tree: an executable bit lost by a rename-into-place edit, or another
 * blob staged with the working bytes put back, is a tree the run did not prove.
 */
test('a lost executable bit or a newly staged blob is named as a changed tree', async () => {
  const root = await checkout();
  const target = path.join(await tempRoot('gate-snapshot-modes-'), 'tree');
  const snapshot = await takeGateSnapshot({ checkout: root, target });
  expect(await describeSnapshotAgreement(root, snapshot)).toContain('is the snapshot');
  await chmod(path.join(root, 'tool.sh'), 0o644);
  expect(await describeSnapshotAgreement(root, snapshot)).toContain(
    'changed while the gates ran',
  );
  await chmod(path.join(root, 'tool.sh'), 0o755);
  expect(await describeSnapshotAgreement(root, snapshot)).toContain('is the snapshot');
  await writeFile(path.join(root, 'new.txt'), 'staged instead\n');
  await git(root, 'add', 'new.txt');
  await writeFile(path.join(root, 'new.txt'), 'untracked\n');
  expect(await describeSnapshotAgreement(root, snapshot)).toContain(
    'changed while the gates ran',
  );
}, 120_000);

/*
 * The install must leave the tree as it is: a bin committed without its executable bit is
 * chmod-ed by it, which a check made after the install can never see. The snapshot compares the
 * untouched copy with the installed one and names what changed.
 */
test('an install that changes a tracked file stops the snapshot and names it', async () => {
  const root = await tempRoot('gate-snapshot-bin-');
  await mkdir(path.join(root, 'pkg'));
  await writeFile(
    path.join(root, 'pkg/package.json'),
    '{"name":"fixture-pkg","version":"1.0.0","bin":{"fixture-tool":"tool.ts"}}\n',
  );
  await writeFile(path.join(root, 'pkg/tool.ts'), '#!/usr/bin/env bun\n');
  await chmod(path.join(root, 'pkg/tool.ts'), 0o644);
  await writeFile(
    path.join(root, 'package.json'),
    '{"name":"fixture","private":true,"workspaces":["pkg"],"dependencies":{"fixture-pkg":"workspace:*"}}\n',
  );
  await writeFile(path.join(root, '.gitignore'), 'node_modules\n');
  await requireProcess([process.execPath, 'install'], root);
  await chmod(path.join(root, 'pkg/tool.ts'), 0o644);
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
  expect(await git(root, 'ls-files', '-s', 'pkg/tool.ts')).toStartWith('100644');
  const target = path.join(await tempRoot('gate-snapshot-bin-target-'), 'tree');
  await expect(takeGateSnapshot({ checkout: root, target })).rejects.toThrow(
    'gate-snapshot-install-changed-tracked: the install changed pkg/tool.ts',
  );
}, 120_000);

/*
 * A file that already differs from the index reads ` M` before the install and ` M` after it,
 * whatever the install did to it, and a link's size is the length of its target. An install that
 * rewrote such a file to other bytes of the same length, or pointed a modified link at another
 * target of the same length, left the status and the size as they were; the snapshot now compares
 * what the bytes and the target are.
 */
async function modifiedCheckout(
  install: 'rewrites' | 'rewrites-identically',
): Promise<string> {
  const root = await tempRoot('gate-snapshot-rewrite-');
  await mkdir(path.join(root, 'pkg'));
  await writeFile(
    path.join(root, 'pkg/package.json'),
    '{"name":"fixture-pkg","version":"1.0.0"}\n',
  );
  const manifest = (postinstall?: string) =>
    `${JSON.stringify({
      name: 'fixture',
      private: true,
      workspaces: ['pkg'],
      dependencies: { 'fixture-pkg': 'workspace:*' },
      ...(postinstall ? { scripts: { postinstall } } : {}),
    })}\n`;
  /* The install that makes the lockfile does not run the rewrite; the one in the snapshot does. */
  await writeFile(path.join(root, 'package.json'), manifest());
  await requireProcess([process.execPath, 'install'], root);
  await writeFile(path.join(root, '.gitignore'), 'node_modules\n');
  await writeFile(path.join(root, 'data.txt'), 'base\n');
  await writeFile(path.join(root, 'a.txt'), 'a\n');
  await writeFile(path.join(root, 'b.txt'), 'b\n');
  await writeFile(path.join(root, 'c.txt'), 'c\n');
  await symlink('a.txt', path.join(root, 'link.txt'));
  await writeFile(
    path.join(root, 'rewrite.ts'),
    install === 'rewrites'
      ? "import { rmSync, symlinkSync, writeFileSync } from 'node:fs';\nwriteFileSync('data.txt', 'BBBB\\n');\nrmSync('link.txt');\nsymlinkSync('b.txt', 'link.txt');\n"
      : "import { rmSync, symlinkSync, writeFileSync } from 'node:fs';\nwriteFileSync('data.txt', 'AAAA\\n');\nrmSync('link.txt');\nsymlinkSync('c.txt', 'link.txt');\n",
  );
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
  await writeFile(path.join(root, 'package.json'), manifest('bun rewrite.ts'));
  await git(root, 'add', 'package.json');
  /* Both already differ from the commit, with the length the install will write. */
  await writeFile(path.join(root, 'data.txt'), 'AAAA\n');
  await rm(path.join(root, 'link.txt'));
  await symlink('c.txt', path.join(root, 'link.txt'));
  return root;
}

test('an install that rewrites a modified file or link to the same length stops the snapshot', async () => {
  const root = await modifiedCheckout('rewrites');
  const target = path.join(await tempRoot('gate-snapshot-rewrite-target-'), 'tree');
  const failure = await takeGateSnapshot({ checkout: root, target }).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  expect(failure).toStartWith(
    'gate-snapshot-install-changed-tracked: the install changed ',
  );
  expect(failure).toContain('data.txt');
  expect(failure).toContain('link.txt');
}, 120_000);

test('an install that writes a modified file and link exactly as they were is not a change', async () => {
  const root = await modifiedCheckout('rewrites-identically');
  const target = path.join(await tempRoot('gate-snapshot-rewrite-same-'), 'tree');
  const snapshot = await takeGateSnapshot({ checkout: root, target });
  expect(await readFile(path.join(target, 'data.txt'), 'utf8')).toBe('AAAA\n');
  expect(await readlink(path.join(target, 'link.txt'))).toBe('c.txt');
  expect(snapshot.fingerprint).toHaveLength(64);
}, 120_000);
