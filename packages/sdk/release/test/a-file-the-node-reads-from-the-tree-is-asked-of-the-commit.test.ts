import { expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { releaseTreeFilesMissing } from '../src/engine/release-tree.ts';
import { runPreDeployChecks } from '../src/runner/pre-deploy-check.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();

/** A committed repository holding `files`; `uncommitted` lie in the working tree only. */
async function repository(files: readonly string[], uncommitted: readonly string[] = []) {
  const root = await tempRoot('stitchdevkit-release-tree-');
  for (const file of [...files, ...uncommitted]) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    /* A manifest is read before the tree is asked, so it has to be one. */
    await writeFile(
      path.join(root, file),
      file.endsWith('package.json') ? '{ "name": "fixture" }\n' : `${file}\n`,
    );
  }
  await git(root, 'init', '-b', 'main');
  await git(root, 'add', ...files);
  await commit(root, 'tree');
  return root;
}

/*
 * A project's candidate names `scripts/release/bun.lock`, as a project whose release tooling is a
 * package of its own does, and the repository has no such file. The check before the release asks the commit and names
 * it, before anything is built; a file that is only in the working tree is named for the commit.
 */
test('a file the candidate names and the repository lacks refuses the release before anything is built', async () => {
  const project = boundReleaseProject({
    ...portableProject,
    candidate: {
      ...portableProject.candidate,
      identityFiles: ['bun.lock', 'scripts/release/bun.lock'],
    },
  });
  const root = await repository(['package.json', 'bun.lock']);
  expect(await releaseTreeFilesMissing(root, project)).toEqual([
    'scripts/release/bun.lock',
  ]);
  const config = defineReleaseDeployConfig({
    project,
    projectRoot: root,
    artifactRoot: path.join(root, '.release-artifacts'),
    runnerEntrypoint: path.join(root, 'scripts/runner.ts'),
  });
  await expect(runPreDeployChecks(config, () => {})).rejects.toThrow(
    'release-tree-file-missing: the commit holds no scripts/release/bun.lock, which the node reads',
  );
  /* Written and not committed — the state a check of a first installation meets: named, not refused. */
  await mkdir(path.join(root, 'scripts/release'), { recursive: true });
  await writeFile(path.join(root, 'scripts/release/bun.lock'), 'lock\n');
  const said: string[] = [];
  const settled = await runPreDeployChecks(config, (line) => said.push(line)).then(
    () => 'passed',
    (error: unknown) => String(error),
  );
  expect(settled).not.toContain('release-tree-file-missing');
  expect(said).toContain(
    '⚠ scripts/release/bun.lock: in the working tree and not in the commit; commit before the release, the node reads it from the release tree',
  );
  /* Ignored by Git, it is a file no commit will take: refused, with the way past the ignore. */
  await writeFile(path.join(root, '.gitignore'), 'scripts/release/\n');
  await expect(runPreDeployChecks(config, () => {})).rejects.toThrow(
    'scripts/release/bun.lock: ignored by Git, so no commit takes it as the tree stands; commit it past the ignore (git add -f)',
  );
  await rm(path.join(root, '.gitignore'));
  /* The positive control: committed, the file is held; a directory entry is held by a file under it. */
  await git(root, 'add', 'scripts/release/bun.lock');
  await commit(root, 'lock');
  expect(await releaseTreeFilesMissing(root, project)).toEqual([]);
  const withDirectory = boundReleaseProject({
    ...project,
    candidate: { ...project.candidate, identityFiles: ['scripts/release'] },
  });
  expect(await releaseTreeFilesMissing(root, withDirectory)).toEqual([]);
  /* Deleting a committed identity file from the working tree is caught before commit too. */
  await rm(path.join(root, 'scripts/release/bun.lock'));
  await expect(runPreDeployChecks(config, () => {})).rejects.toThrow(
    'release-tree-file-missing: the commit holds no scripts/release/bun.lock, which the node reads',
  );
});
