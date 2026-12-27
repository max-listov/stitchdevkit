import { expect, test } from 'bun:test';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import { materializeRuntimeState } from '../src/engine/runtime-state.ts';
import { createSystemdRuntimeStateProject } from './fixtures/systemd-runtime-state-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

/*
 * The chain above the runtime state is shared by every process of the release and a directory
 * has one group: two processes under two groups cannot both be admitted without admitting a
 * third party, so the release refuses before it changes a mode or an owner.
 */
test('refuses runtime state owned by two groups before it touches the state root', async () => {
  const fixture = await createReleaseFixture();
  const releaseRoot = await tempRoot('devkit-runtime-state-groups-release-');
  const output = 'packages/frontend/.next';
  await mkdir(path.join(releaseRoot, output, 'cache'), { recursive: true });
  const stateRoot = path.join(fixture.runtimeRoot, 'state');
  await mkdirExactMode(stateRoot, { mode: 0o750, recursive: true });
  const project = await createSystemdRuntimeStateProject({
    fixture,
    output,
    runtimeStatePaths: [`${output}/cache/images`],
    user: 'webuser',
    group: 'webgroup',
    worker: {
      user: 'workeruser',
      group: 'workergroup',
      runtimeStatePaths: [`${output}/cache/jobs`],
    },
  });
  const chowned: string[] = [];
  const refusal = materializeRuntimeState({
    project,
    releaseRoot,
    runtimeStateRoot: path.join(stateRoot, 'runtime', 'releases', fixture.sha),
    platform: 'linux',
    geteuid: () => 0,
    resolveOwner: async (user) =>
      user === 'webuser' ? { uid: 1001, gid: 1002 } : { uid: 1003, gid: 1004 },
    chown: async (targetPath) => {
      chowned.push(targetPath);
    },
  });
  await expect(refusal).rejects.toThrow(
    'runtime-state-groups-diverge: the runtime state of this release is owned by groups 1002, 1004',
  );
  expect(chowned).toEqual([]);
  expect((await stat(stateRoot)).mode & 0o777).toBe(0o750);
});
