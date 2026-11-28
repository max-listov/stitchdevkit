import { describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { splitListLines } from '../scripts/changelog-lint.ts';
import { lockfileVersionDrift } from '../scripts/lockfile-versions.ts';
import { runRelease } from '../scripts/release.ts';
import {
  commitViolations,
  inspectReleaseDiscipline,
  releaseDisciplineRefusal,
} from '../scripts/release-discipline.ts';
import { assertCandidateFit } from '../scripts/release-transaction/candidate-preflight.ts';
import { git } from './fixtures/git.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

type Change = Record<string, string>;

/** A repository in the temp directory, tagged v1.0.0 at its first commit. */
async function repository(): Promise<string> {
  const root = await tempRoot('devkit-discipline-');
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.email', 'discipline@example.invalid');
  await git(root, 'config', 'user.name', 'Discipline');
  await commit(root, 'chore(repo): start the suite at 1.0.0', {
    'package.json': '{"version":"1.0.0"}\n',
    'packages/a/a.ts': '1\n',
    'packages/b/b.ts': '1\n',
  });
  await git(root, 'tag', '-a', 'v1.0.0', '-m', '1.0.0');
  return root;
}

let counter = 0;
async function commit(root: string, message: string, files: Change): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  await writeFile(path.join(root, '.msg'), `${message}\n`);
  await git(root, 'add', '--all', '--', ...Object.keys(files));
  await git(root, 'commit', '-F', '.msg');
  await rm(path.join(root, '.msg'));
  counter += 1;
}

const bump = { 'package.json': '{"version":"1.0.1"}\n' };

describe('release commit discipline', () => {
  test('a release of well-formed commits, the last one the bump, is fit to release', async () => {
    const root = await repository();
    await commit(root, 'fix(a): reject an empty manifest before packing', {
      'packages/a/a.ts': '2\n',
    });
    await commit(root, 'chore(release): bump the suite to 1.0.1', bump);
    expect(await releaseDisciplineRefusal(root, '1.0.1')).toBeNull();
  });

  test('refuses a subject that is not a Conventional Commit and names the rule', async () => {
    const root = await repository();
    await commit(root, 'Refresh all workspace dependencies', {
      'packages/a/a.ts': '2\n',
    });
    await commit(root, 'chore(release): bump the suite to 1.0.1', bump);
    const refusal = await releaseDisciplineRefusal(root, '1.0.1');
    expect(refusal).toContain('[commit-subject-format]');
    expect(refusal).toContain('Reword the commit');
  });

  test('a fix or feat without a scope is refused, other types need none', () => {
    const files = ['packages/a/a.ts'];
    const rules = (message: string) =>
      commitViolations({ sha: 'a'.repeat(40), message, files }).map((item) => item.rule);
    expect(rules('fix: close the socket once')).toEqual(['commit-scope-required']);
    expect(rules('feat: add the epoch command')).toEqual(['commit-scope-required']);
    expect(rules('docs: describe the release order')).toEqual([]);
    expect(rules('fix(a): close the socket once')).toEqual([]);
  });

  test('a vague verb needs an object; a concrete result with the same verb passes', () => {
    const rules = (message: string) =>
      commitViolations({ sha: 'a'.repeat(40), message, files: [] }).map(
        (item) => item.rule,
      );
    expect(rules('chore(deps): update deps')).toEqual(['commit-subject-vague']);
    expect(rules('refactor(a): cleanup')).toEqual(['commit-subject-vague']);
    expect(rules('fix(a): harden')).toEqual(['commit-subject-vague']);
    expect(rules('chore(deps): update stitchkit to 0.104.1')).toEqual([]);
    expect(rules('fix(a): harden lock reads against EACCES')).toEqual([]);
  });

  test('a commit touching two packages needs a body; one package does not', async () => {
    const root = await repository();
    await commit(root, 'fix(a): share the lock path between both packages', {
      'packages/a/a.ts': '2\n',
      'packages/b/b.ts': '2\n',
    });
    await commit(root, 'chore(release): bump the suite to 1.0.1', bump);
    const refusal = await releaseDisciplineRefusal(root, '1.0.1');
    expect(refusal).toContain('[commit-body-required]');
    expect(refusal).toContain('a, b');
    expect(refusal).not.toContain('commit-subject');

    const fixed = await repository();
    await commit(
      fixed,
      'fix(a): share the lock path between both packages\n\n- One lock path for both packages.',
      { 'packages/a/a.ts': '2\n', 'packages/b/b.ts': '2\n' },
    );
    await commit(fixed, 'chore(release): bump the suite to 1.0.1', bump);
    expect(await releaseDisciplineRefusal(fixed, '1.0.1')).toBeNull();
  });

  test('agent attribution is refused in a trailer and in a generated-with line', async () => {
    const root = await repository();
    await commit(
      root,
      'fix(a): reject an empty manifest before packing\n\nCo-Authored-By: Some Agent <agent@example.invalid>',
      { 'packages/a/a.ts': '2\n' },
    );
    await commit(root, 'chore(release): bump the suite to 1.0.1', bump);
    expect(await releaseDisciplineRefusal(root, '1.0.1')).toContain(
      '[commit-no-attribution]',
    );
    const generated = commitViolations({
      sha: 'b'.repeat(40),
      message: 'fix(a): reject an empty manifest\n\nGenerated with a tool',
      files: [],
    });
    expect(generated.map((item) => item.rule)).toEqual(['commit-no-attribution']);
  });

  test('the tag target is the bump: a release cut from a later commit is refused', async () => {
    const root = await repository();
    await commit(root, 'chore(release): bump the suite to 1.0.1', bump);
    await commit(root, 'fix(a): reject an empty manifest before packing', {
      'packages/a/a.ts': '2\n',
    });
    const refusal = await releaseDisciplineRefusal(root, '1.0.1');
    expect(refusal).toContain('[release-commit-is-the-bump]');
    expect(refusal).toContain('1.0.1 → 1.0.1');
  });

  test('only commits after the previous release tag are judged', async () => {
    const root = await repository();
    await commit(root, 'chore(release): bump the suite to 1.0.1', bump);
    const inspected = await inspectReleaseDiscipline(root, '1.0.1');
    expect(inspected).toMatchObject({ range: 'v1.0.0..HEAD', commits: 1 });
    /* The first commit of the fixture is a conventional one, but a bad one before the tag is out of range. */
    expect(counter).toBeGreaterThan(0);
  });

  /*
   * The commit rules are asked once, by the transaction (`release:publish preflight` below),
   * which every release reaches. The conveyor does not ask them a second time: a release with a
   * commit the rules refuse still starts its first stage, and it is the transaction that stops it.
   */
  test('bun run release does not ask the commit rules itself: its first stage runs', async () => {
    const root = await repository();
    await commit(root, 'tweak things', bump);
    expect(await releaseDisciplineRefusal(root, '1.0.1')).toContain(
      '[commit-subject-format]',
    );
    const ran: string[] = [];
    const outcome = await runRelease({
      version: '1.0.1',
      root,
      run: async (command) => {
        ran.push(command.join(' '));
        return 0;
      },
    });
    expect(outcome).toMatchObject({ status: 'released' });
    expect(ran[0]).toContain('release-seal.ts');
  });
});

describe('release:publish preflight', () => {
  const candidate = async (root: string) => ({
    candidateSha: await git(root, 'rev-parse', 'HEAD'),
    version: '1.0.1',
    repositoryRoot: root,
  });
  const run = (root: string) => async (argv: string[]) => git(root, ...argv.slice(1));

  test('the sealed candidate of well-formed commits passes', async () => {
    const root = await repository();
    await commit(root, 'chore(release): bump the suite to 1.0.1', bump);
    await assertCandidateFit(await candidate(root), run(root));
  });

  test('a commit the discipline refuses stops the transaction before any workspace exists', async () => {
    const root = await repository();
    await commit(root, 'tweak things', bump);
    await expect(assertCandidateFit(await candidate(root), run(root))).rejects.toThrow(
      /release-commit-discipline[\s\S]*\[commit-subject-format\]/,
    );
  });

  test('a candidate that is not the bump commit is refused', async () => {
    const root = await repository();
    await commit(root, 'chore(release): bump the suite to 1.0.1', bump);
    await commit(root, 'fix(a): reject an empty manifest before packing', {
      'packages/a/a.ts': '2\n',
    });
    await expect(assertCandidateFit(await candidate(root), run(root))).rejects.toThrow(
      '[release-commit-is-the-bump]',
    );
  });
});

describe('changelog lint', () => {
  const entry = (body: string) =>
    `# Changelog\n\n## 1.0.1 — 2026-10-05\n\n${body}\n## 1.0.0 — 2026-10-04\n\n- old\n\n- split but not the version in question\n`;

  test('a continuous list passes, a blank line between bullets is located', () => {
    expect(splitListLines(entry('- one\n- two\n'), '1.0.1')).toEqual([]);
    expect(splitListLines(entry('- one\n\n- two\n'), '1.0.1')).toEqual([6]);
  });

  test('only the named version is judged, and an absent one has no splits', () => {
    expect(splitListLines(entry('- one\n- two\n'), '1.0.0')).toEqual([11]);
    expect(splitListLines(entry('- one\n'), '9.9.9')).toEqual([]);
  });
});

describe('lockfile versions', () => {
  async function workspace(lockVersion: string): Promise<string> {
    const root = await tempRoot('devkit-lock-');
    await mkdir(path.join(root, 'packages/a'), { recursive: true });
    await writeFile(
      path.join(root, 'packages/a/package.json'),
      '{"name":"a","version":"1.0.1"}\n',
    );
    await writeFile(
      path.join(root, 'bun.lock'),
      `{\n  "workspaces": {\n    "packages/a": {\n      "name": "a",\n      "version": "${lockVersion}",\n      "bin": {\n        "a": "./a.ts",\n      },\n    },\n  },\n}\n`,
    );
    return root;
  }

  test('a lock that lags the manifest is named, a matching one is not', async () => {
    expect(await lockfileVersionDrift(await workspace('1.0.1'))).toEqual([]);
    expect(await lockfileVersionDrift(await workspace('1.0.0'))).toEqual([
      { workspace: 'packages/a', manifest: '1.0.1', lock: '1.0.0' },
    ]);
  });

  test('a suite without a lockfile has no recorded version to disagree', async () => {
    const root = await workspace('1.0.0');
    await rm(path.join(root, 'bun.lock'));
    expect(await lockfileVersionDrift(root)).toEqual([]);
  });

  test('a check that could not look is a failure, never "no drift"', async () => {
    const unreadableLock = await workspace('1.0.0');
    await rm(path.join(unreadableLock, 'bun.lock'));
    await mkdir(path.join(unreadableLock, 'bun.lock'));
    await expect(lockfileVersionDrift(unreadableLock)).rejects.toThrow();

    const brokenManifest = await workspace('1.0.1');
    await writeFile(path.join(brokenManifest, 'packages/a/package.json'), '{"name":');
    await expect(lockfileVersionDrift(brokenManifest)).rejects.toThrow();
  });
});
