import { expect, test } from 'bun:test';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { addReleaseWorktree } from '../src/engine/release-tree.ts';
import { removeInterruptedCandidates } from '../src/engine/stages/sync.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

/** A node's repository holding one commit of a site whose output is ignored beside it. */
async function repository() {
  const root = await tempRoot('devkit-sparse-tree-');
  const repositoryRoot = path.join(root, 'repo.git');
  await mkdir(path.join(repositoryRoot, 'site'), { recursive: true });
  await writeFile(path.join(repositoryRoot, '.gitignore'), 'node_modules/\n');
  await writeFile(path.join(repositoryRoot, 'site/.gitignore'), 'dist/\n');
  await writeFile(path.join(repositoryRoot, 'package.json'), '{}\n');
  await writeFile(path.join(repositoryRoot, 'bun.lock'), 'lock\n');
  await writeFile(path.join(repositoryRoot, 'AGENTS.md'), '# private\n');
  await git(repositoryRoot, 'init', '-b', 'main');
  await git(repositoryRoot, 'add', '.');
  await commit(repositoryRoot, 'site');
  return { root, repositoryRoot, sha: await git(repositoryRoot, 'rev-parse', 'HEAD') };
}

/*
 * A release that runs nothing keeps only what the node reads, and the outputs it places stay out of
 * `git status` by the commit's ignore files — a nested one too, which the tree does not hold: Git
 * reads an ignore file the sparse checkout skipped from the index. A tree whose output read as
 * untracked would be refused by its rehearsal and could not be removed by any later release.
 */
test('an output a nested ignore file names is not a change of a sparse release tree', async () => {
  const { root, repositoryRoot, sha } = await repository();
  const releaseRoot = path.join(root, 'releases', sha);
  await addReleaseWorktree({
    repositoryRoot,
    releaseRoot,
    sha,
    sparse: ['.gitignore', 'bun.lock', 'package.json'],
  });
  await mkdir(path.join(releaseRoot, 'site/dist'), { recursive: true });
  await writeFile(path.join(releaseRoot, 'site/dist/index.html'), '<h1>home</h1>');
  expect(await git(releaseRoot, 'status', '--porcelain')).toBe('');
  await expect(stat(path.join(releaseRoot, 'AGENTS.md'))).rejects.toThrow('ENOENT');
});

/*
 * A tree registered and never filled has an empty index: every file of the commit reads as
 * deleted, and the removal of an interrupted candidate refuses a worktree that is not clean. The
 * failed filling removes it, so the next release of the SHA registers it again.
 */
test('a sparse release tree whose filling fails is removed, and the SHA is registered again', async () => {
  const { root, repositoryRoot, sha } = await repository();
  const releaseRoot = path.join(root, 'releases', sha);
  /* The commit's lockfile cannot be read: the object is gone from the node's repository. */
  const blob = await git(repositoryRoot, 'rev-parse', `${sha}:bun.lock`);
  const object = path.join(
    repositoryRoot,
    '.git/objects',
    blob.slice(0, 2),
    blob.slice(2),
  );
  const lock = await Bun.file(object).bytes();
  await rm(object);
  await expect(
    addReleaseWorktree({
      repositoryRoot,
      releaseRoot,
      sha,
      sparse: ['.gitignore', 'bun.lock', 'package.json'],
    }),
  ).rejects.toThrow('read-tree -mu HEAD');
  await expect(stat(releaseRoot)).rejects.toThrow('ENOENT');
  expect(await git(repositoryRoot, 'worktree', 'list')).not.toContain(releaseRoot);

  await writeFile(object, lock);
  await addReleaseWorktree({
    repositoryRoot,
    releaseRoot,
    sha,
    sparse: ['.gitignore', 'bun.lock', 'package.json'],
  });
  expect(await git(releaseRoot, 'status', '--porcelain')).toBe('');
});

/*
 * The process that registered a sparse tree can die before it fills it — killed, out of memory,
 * the power gone. What it leaves is a `.git` file over an empty index; the next release removes it
 * as the engine's own instead of refusing it as a changed candidate, which would hold every release.
 */
test('a sparse tree left unfilled by a process that died is removed by the next release', async () => {
  const fixture = await createReleaseFixture();
  const layout = createReleaseLayout(fixture.options);
  await mkdir(layout.releasesRoot, { recursive: true });
  const unfilled = path.join(layout.releasesRoot, fixture.options.sha);
  await git(
    fixture.options.project.repositoryRoot,
    'worktree',
    'add',
    '--detach',
    '--no-checkout',
    unfilled,
    fixture.options.sha,
  );
  expect(await readdir(unfilled)).toEqual(['.git']);
  expect(await removeInterruptedCandidates(fixture.options, layout)).toBe(1);
  await expect(stat(unfilled)).rejects.toThrow('ENOENT');
});

/*
 * `read-tree` writes the commit's files before the index, so a process that died inside it leaves
 * some files of the commit over an empty index; that tree is the engine's own as well. A tree whose
 * index holds the commit is a candidate, and one with nothing but `.git` over that index is a
 * changed one, refused as such.
 */
test('a tree filled in part is removed, and a changed candidate is refused', async () => {
  const fixture = await createReleaseFixture();
  const layout = createReleaseLayout(fixture.options);
  await mkdir(layout.releasesRoot, { recursive: true });
  const partial = path.join(layout.releasesRoot, fixture.options.sha);
  const repository = fixture.options.project.repositoryRoot;
  await git(
    repository,
    'worktree',
    'add',
    '--detach',
    '--no-checkout',
    partial,
    fixture.options.sha,
  );
  const [first] = (await git(partial, 'ls-tree', '--name-only', 'HEAD')).split('\n');
  if (!first) throw new Error('the commit names a file');
  await writeFile(path.join(partial, first), await git(partial, 'show', `HEAD:${first}`));
  expect(await removeInterruptedCandidates(fixture.options, layout)).toBe(1);
  await expect(stat(partial)).rejects.toThrow('ENOENT');

  const changed = path.join(layout.releasesRoot, fixture.options.sha);
  await git(
    repository,
    'worktree',
    'add',
    '--detach',
    '--no-checkout',
    changed,
    fixture.options.sha,
  );
  await git(changed, 'read-tree', 'HEAD');
  expect(await readdir(changed)).toEqual(['.git']);
  await expect(removeInterruptedCandidates(fixture.options, layout)).rejects.toThrow(
    'Interrupted candidate is not clean',
  );
});
