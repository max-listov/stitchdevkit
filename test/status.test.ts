import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  disk,
  interpretDisk,
  interpretTag,
  interpretTree,
  tag,
  tree,
} from '../scripts/status.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { absentPath, temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/*
 * Three outcomes, never two. A source that cannot be reached is `?` and never
 * green: a check that quietly answers "ok" to a question it could not ask is
 * worse than no check at all, and every line here is written against that.
 */
describe('what a tree and its remote say', () => {
  test('a clean tree that matches its remote is green', () => {
    expect(interpretTree({ porcelain: '', head: 'abc1234', counts: '0\t0' })).toEqual([
      { subject: 'tree', state: 'ok', detail: 'abc1234, 0 uncommitted file(s)' },
      { subject: 'remote', state: 'ok', detail: '0 ahead, 0 behind origin/main' },
    ]);
  });

  /* Dirty is a review buffer, not a failure — so it is `?`, never bad. */
  test('a dirty tree is unknown and an unpushed commit is bad', () => {
    const [tree, remote] = interpretTree({
      porcelain: ' M a.ts\n M b.ts',
      head: 'abc1234',
      counts: '0\t3',
    });
    expect(tree?.state).toBe('unknown');
    expect(tree?.detail).toContain('2 uncommitted file(s)');
    expect(remote?.state).toBe('bad');
    expect(remote?.detail).toBe('3 ahead, 0 behind origin/main');
  });

  test('an unreadable remote is unknown, not green', () => {
    const [, remote] = interpretTree({ porcelain: '', head: 'abc1234', counts: null });
    expect(remote?.state).toBe('unknown');
    expect(remote?.detail).toBe('origin/main not readable');
  });
});

describe('whether the tag proves the version', () => {
  test('a tag that is HEAD is green', () => {
    expect(
      interpretTag({ version: '0.81.22', tagged: 'aaa', head: 'aaa', built: true }).state,
    ).toBe('ok');
  });

  /**
   * The permanent red, arrived at from the other direction. Committing anything
   * moves HEAD past the tag, and the first version of this line called that `✗`
   * — so the board went red on the commit that fixed something and stayed red
   * until the next release, which is what teaches a reader to stop looking.
   */
  test('unreleased work on top of the tag is not a fault', () => {
    const line = interpretTag({
      version: '0.81.22',
      tagged: 'aaaaaaaaaa',
      head: 'bbbbbbbbbb',
      built: true,
    });
    expect(line.state).toBe('unknown');
    expect(line.detail).toContain('unreleased work on top');
    expect(line.detail).toContain('aaaaaaa');
    expect(line.detail).toContain('bbbbbbb');
  });

  /* A HEAD the tag cannot reach: the checkout and the published version diverged. */
  test('a tag that does not reach HEAD names both sides and stays bad', () => {
    const line = interpretTag({
      version: '0.81.22',
      tagged: 'aaaaaaaaaa',
      head: 'bbbbbbbbbb',
      built: false,
    });
    expect(line.state).toBe('bad');
    expect(line.detail).toContain('does not reach it');
    expect(line.detail).toContain('aaaaaaa');
    expect(line.detail).toContain('bbbbbbb');
  });

  /* Ancestry git would not answer is `?`, not a guess in either direction. */
  test('an unreadable ancestry is neither green nor a fault', () => {
    const line = interpretTag({
      version: '0.81.22',
      tagged: 'aaaaaaaaaa',
      head: 'bbbbbbbbbb',
      built: null,
    });
    expect(line.state).toBe('unknown');
    expect(line.detail).toContain('ancestry unreadable');
  });

  /* Absent is an answer: the version claims to be published and nothing proves it. */
  test('a missing tag is bad rather than unknown', () => {
    expect(
      interpretTag({ version: '0.81.22', tagged: null, head: 'aaa', built: null }),
    ).toEqual({
      subject: 'tag',
      state: 'bad',
      detail: 'v0.81.22 does not exist',
    });
  });
});

/*
 * The reading, against real git rather than a shape. `merge-base --is-ancestor`
 * answers in its exit code and prints nothing at all, so a caller that read its
 * output would get the empty string from both answers and see no difference —
 * the interpreter above would then be correct and fed a constant.
 */
describe('what the tag line reads out of a repository', () => {
  async function repository(): Promise<string> {
    const root = await tempRoot('devkit-status-tag-');
    const git = async (...argv: string[]) => {
      await requireProcess(['git', ...argv], root);
    };
    await git('init', '-b', 'main');
    await git('config', 'user.email', 'status@example.test');
    await git('config', 'user.name', 'Status Test');
    await writeFile(path.join(root, 'a.txt'), 'first\n');
    await git('add', 'a.txt');
    await git('commit', '-m', 'first');
    return root;
  }

  async function commit(root: string, text: string): Promise<void> {
    await writeFile(path.join(root, 'a.txt'), text);
    await requireProcess(['git', 'commit', '-am', text], root);
  }

  async function annotate(root: string, name: string): Promise<void> {
    await requireProcess(['git', 'tag', '-a', name, '-m', name], root);
  }

  test('a tag on the checked-out commit is green', async () => {
    const root = await repository();
    await annotate(root, 'v1.0.0');

    expect(await tag('1.0.0', root)).toMatchObject({
      state: 'ok',
      detail: 'v1.0.0 is HEAD',
    });
  });

  test('a commit on top of the tag reads as unreleased work, not a fault', async () => {
    const root = await repository();
    await annotate(root, 'v1.0.0');
    await commit(root, 'second\n');

    const line = await tag('1.0.0', root);
    expect(line.state).toBe('unknown');
    expect(line.detail).toContain('unreleased work on top');
  });

  test('a tag on a line the checkout left reads as the fault it is', async () => {
    const root = await repository();
    await commit(root, 'second\n');
    await annotate(root, 'v1.0.0');
    await requireProcess(['git', 'reset', '--hard', 'HEAD~1'], root);

    const line = await tag('1.0.0', root);
    expect(line.state).toBe('bad');
    expect(line.detail).toContain('does not reach it');
  });

  test('a version with no tag at all is named absent', async () => {
    const root = await repository();

    expect(await tag('9.9.9', root)).toMatchObject({
      state: 'bad',
      detail: 'v9.9.9 does not exist',
    });
  });

  /*
   * The pair whose order is the whole meaning. `--left-right --count` on
   * `origin/main...main` prints remote-only first and checkout-only second; read
   * the other way round the line says "0 ahead" over an unpushed commit, which
   * is the one thing this subject exists to refuse.
   */
  test('an unpushed commit is counted as ahead, not as behind', async () => {
    const root = await repository();
    const bare = await tempRoot('devkit-status-origin-');
    const run = async (cwd: string, ...argv: [string, ...string[]]) => {
      await requireProcess(argv, cwd);
    };
    await run(bare, 'git', 'init', '--bare', '-b', 'main');
    await run(root, 'git', 'remote', 'add', 'origin', bare);
    await run(root, 'git', 'push', '-u', 'origin', 'main');

    const [, synced] = await tree(root);
    expect(synced).toMatchObject({ state: 'ok' });
    expect(synced?.detail).toBe('0 ahead, 0 behind origin/main');

    await commit(root, 'second\n');
    const [dirty, remote] = await tree(root);
    expect(dirty?.state).toBe('ok');
    expect(remote?.state).toBe('bad');
    expect(remote?.detail).toBe('1 ahead, 0 behind origin/main');
  });

  /* A repository with no remote at all is `?`, never a green "0 ahead". */
  test('a tree with no remote branch is unknown rather than in sync', async () => {
    const root = await repository();
    await writeFile(path.join(root, 'b.txt'), 'unstaged\n');

    const [worktree, remote] = await tree(root);
    expect(worktree?.state).toBe('unknown');
    expect(worktree?.detail).toContain('1 uncommitted file(s)');
    expect(remote).toMatchObject({
      state: 'unknown',
      detail: 'origin/main not readable',
    });
  });
});

describe('room to publish', () => {
  test('exact bytes and high occupancy cannot round into green', () => {
    expect(interpretDisk('Avail Use%\n5368709119 80%').state).toBe('bad');
    expect(interpretDisk('Avail Use%\n5368709120 80%').state).toBe('ok');
    expect(interpretDisk('Avail Use%\n5963579392 97%').state).toBe('bad');
  });
  test('plenty is green and almost none is bad', () => {
    const header = 'Avail Use%\n';
    expect(interpretDisk(`${header}  42949672960  60%`).state).toBe('ok');
    expect(interpretDisk(`${header}   2147483648  99%`)).toMatchObject({
      state: 'bad',
      detail: expect.stringContaining('bounds only the runs it starts'),
    });
  });

  /* The reading, against real df: the columns are parsed by position. */
  test('the root filesystem answers with a gigabyte count and a percentage', async () => {
    const line = await disk('/');
    expect(line.state).not.toBe('unknown');
    expect(line.detail).toMatch(/^\d+ bytes free, \d+% used(?:; .+)?$/);
  });

  test('a path df cannot answer for is unknown, not green', async () => {
    expect(
      await disk(absentPath(await tempRoot('status-absent-'), 'filesystem')),
    ).toMatchObject({
      state: 'unknown',
      detail: 'df failed',
    });
  });

  test('output that cannot be read is unknown, not green', () => {
    expect(interpretDisk('').state).toBe('unknown');
    expect(interpretDisk('Avail Use%\n  -  -').state).toBe('unknown');
  });
});
