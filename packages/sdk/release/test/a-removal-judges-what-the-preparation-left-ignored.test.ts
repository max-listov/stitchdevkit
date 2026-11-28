import { describe, expect, test } from 'bun:test';
import { appendFile, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import {
  bindReleaseStateDirectories,
  createReleaseLayout,
} from '../src/engine/layout.ts';
import { PREPARED_IGNORED_RELATIVE_PATH } from '../src/engine/prepared-ignored.ts';
import { threeReleases } from './fixtures/three-releases.ts';

/**
 * A directory the project ignores and no preparation writes, where an application keeps state.
 * Every ignored name of the fixture is one its build writes, so the pattern is added to the
 * repository's own exclude file, which every worktree of it reads.
 */
const LATE_IGNORED = 'late-state';

async function ignoreLateState(root: string): Promise<string> {
  const common = path.resolve(root, await git(root, 'rev-parse', '--git-common-dir'));
  await mkdir(path.join(common, 'info'), { recursive: true });
  await appendFile(path.join(common, 'info/exclude'), `${LATE_IGNORED}/\n`);
  const state = path.join(root, LATE_IGNORED, 'alerts-state.json');
  await mkdir(path.dirname(state), { recursive: true });
  await writeFile(state, 'written by the application\n');
  return state;
}

async function inventoryOf(root: string): Promise<string[]> {
  return JSON.parse(
    await readFile(path.join(root, PREPARED_IGNORED_RELATIVE_PATH), 'utf8'),
  ).entries;
}

describe('a release removal judges ignored content by what the preparation left', () => {
  test('the preparation records its ignored entries, and they are removed with the release', async () => {
    const { first, serving, root, releases, cleanup } = await threeReleases();
    const recorded = await inventoryOf(root(first.sha));
    expect(recorded).toContain('.env');
    expect(recorded).toContain('.build-cache/');
    expect(recorded).not.toContain(`${LATE_IGNORED}/`);

    const report = await cleanup();

    expect(await releases()).toEqual([serving]);
    expect(report.candidates.find((one) => one.sha === first.sha)).toMatchObject({
      outcome: 'removed',
      reason: 'clean registered worktree removed through Git',
    });
  }, 60_000);

  test('an ignored file written after the preparation is a lone copy and refuses', async () => {
    const { first, root, releases, cleanup } = await threeReleases();
    const state = await ignoreLateState(root(first.sha));

    await expect(cleanup()).rejects.toThrow(/Release cleanup partial: .*!! late-state\//);
    expect(await releases()).toContain(first.sha);
    expect(await Bun.file(state).text()).toBe('written by the application\n');
  }, 60_000);

  test('a file added inside a directory the preparation recorded is the preparation’s', async () => {
    const { first, serving, root, releases, cleanup } = await threeReleases();
    /* The boundary: a recorded ignored directory is the build's, whatever is added to it later. */
    await writeFile(path.join(root(first.sha), '.build-cache/late-entry'), 'cache\n');

    await cleanup();

    expect(await releases()).toEqual([serving]);
  }, 60_000);

  test('a release prepared before the inventory is judged as before, and says so', async () => {
    const { first, serving, root, releases, cleanup } = await threeReleases();
    await rm(path.join(root(first.sha), PREPARED_IGNORED_RELATIVE_PATH));
    await ignoreLateState(root(first.sha));

    const report = await cleanup();

    expect(await releases()).toEqual([serving]);
    expect(report.candidates.find((one) => one.sha === first.sha)?.reason).toMatch(
      /ignored entr(y|ies) not judged: prepared before the engine recorded/,
    );
  }, 60_000);

  test('an inventory that cannot be read refuses rather than reading as empty', async () => {
    const { first, root, releases, cleanup } = await threeReleases();
    await writeFile(
      path.join(root(first.sha), PREPARED_IGNORED_RELATIVE_PATH),
      '{broken',
    );

    await expect(cleanup()).rejects.toThrow(
      /Release cleanup partial: .*inventory of what the preparation left ignored is unreadable/,
    );
    expect(await releases()).toContain(first.sha);
  }, 60_000);
});

describe('a release removal reads git status without quoting', () => {
  test('a retired state link whose name holds a space is the placement', async () => {
    const { first, serving, layout, releases, cleanup } = await threeReleases();
    await bindReleaseStateDirectories(
      createReleaseLayout({
        ...first,
        project: {
          ...first.project,
          stateDirectories: [...first.project.stateDirectories, 'spool dir'],
        },
      }),
    );
    await writeFile(path.join(layout.stateRoot, 'spool dir/live-entry'), 'live\n');

    await cleanup();

    expect(await releases()).toEqual([serving]);
    expect(
      await Bun.file(path.join(layout.stateRoot, 'spool dir/live-entry')).text(),
    ).toBe('live\n');
  }, 60_000);

  test('an unknown file whose name holds a space still refuses, named as it is', async () => {
    const { first, root, releases, cleanup } = await threeReleases();
    await writeFile(path.join(root(first.sha), 'only copy.sql'), 'data\n');

    await expect(cleanup()).rejects.toThrow(
      /Release cleanup partial: .*\?\? only copy\.sql/,
    );
    expect(await releases()).toContain(first.sha);
  }, 60_000);
});

describe('the environment link the engine wrote is its own under any name', () => {
  test('a link to the environment file under a retired name is removed with the release', async () => {
    const { first, serving, layout, root, releases, cleanup } = await threeReleases();
    await symlink(layout.environmentFile, path.join(root(first.sha), 'production.env'));

    await cleanup();

    expect(await releases()).toEqual([serving]);
    expect(await Bun.file(layout.environmentFile).text()).toBe('FIXTURE=true\n');
  }, 60_000);

  test('a link of that name pointing anywhere else still refuses', async () => {
    const { first, root, releases, cleanup } = await threeReleases();
    await symlink('/etc/hostname', path.join(root(first.sha), 'production.env'));

    await expect(cleanup()).rejects.toThrow(
      /Release cleanup partial: .*\?\? production\.env/,
    );
    expect(await releases()).toContain(first.sha);
  }, 60_000);
});
