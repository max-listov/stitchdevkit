import { expect, test } from 'bun:test';
import { programFolders } from 'stitchkit/program';
import { accountFolders, machineFolders, runFolder } from '../src/devkit-folders.ts';

/* A program that only reads a node carries no StitchKit, so DevKit writes its folders once itself. */
test('the folders of DevKit are the ones the module of the family gives', () => {
  const name = 'stitchdevkit';
  for (const root of ['/', '/staged']) {
    expect(programFolders({ name, kind: 'machine', root })).toMatchObject(
      machineFolders(root),
    );
    expect(programFolders({ name, kind: 'user', root })).toMatchObject(
      accountFolders(root),
    );
  }
});

test('a run keeps its files where its environment says, and an empty or relative name says nothing', () => {
  const home = '/home/example-user';
  expect(runFolder('cache', { HOME: home })).toBe(accountFolders(home).cache);
  expect(runFolder('state', { HOME: home, XDG_STATE_HOME: '/srv/state' })).toBe(
    '/srv/state/stitchdevkit',
  );
  for (const named of ['', 'relative'])
    expect(runFolder('cache', { HOME: home, XDG_CACHE_HOME: named })).toBe(
      accountFolders(home).cache,
    );
});
