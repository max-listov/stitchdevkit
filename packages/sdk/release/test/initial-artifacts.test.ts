import { expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  assertInitialArtifacts,
  covered,
} from '../src/adapters/pm2-initial-artifacts.ts';
import { getReleaseProcessBindingEnvironment } from '../src/contract/environment.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();
test('predecessor inventory closes over symlink referents and rejects unbounded roots', async () => {
  const root = await tempRoot('pm2-artifacts-');
  await mkdir(path.join(root, 'code'));
  await writeFile(path.join(root, 'code/main.js'), 'original');
  await writeFile(path.join(root, 'dependency.js'), 'dependency');
  await symlink('../dependency.js', path.join(root, 'code/link.js'));
  await expect(assertInitialArtifacts(root, ['code'])).rejects.toThrow('uncaptured');
  await assertInitialArtifacts(root, ['code', 'dependency.js']);
  await expect(assertInitialArtifacts(root, ['.'])).rejects.toThrow('bounded');
  await expect(assertInitialArtifacts(root, ['code/link.js'])).rejects.toThrow('symlink');
  expect(covered(root, ['code'], path.join(root, 'code/main.js'))).toBe(true);
  expect(covered(root, ['code'], path.join(root, 'code-other/main.js'))).toBe(false);
});
test('explicit state paths survive binding and cannot steal reserved identity names', async () => {
  const fixture = await createReleaseFixture();
  const original = fixture.project.processes[0];
  if (!original) throw new Error('fixture process missing');
  const project = defineReleaseProject({
    ...fixture.project,
    processes: [{ ...original, statePathsEnv: { TEMP_DIR: '/srv/example/temp' } }],
  });
  const input = {
    sha: fixture.sha,
    releaseRoot: '/srv/example/release',
    stateRoot: '/srv/example/state',
  };
  expect(
    getReleaseProcessBindingEnvironment(project, original.name, input).TEMP_DIR,
  ).toBe('/srv/example/temp');
  const invalid = defineReleaseProject({
    ...project,
    processes: [
      { ...original, statePathsEnv: { DEVKIT_RELEASE_SHA: '/srv/example/temp' } },
    ],
  });
  expect(() =>
    getReleaseProcessBindingEnvironment(invalid, original.name, input),
  ).toThrow('reserved');
  const conflicting = defineReleaseProject({
    ...project,
    processes: [
      ...project.processes,
      { ...original, name: 'other', stateRootEnv: ['TEMP_DIR'] },
    ],
  });
  expect(() =>
    getReleaseProcessBindingEnvironment(conflicting, original.name, input),
  ).toThrow('reserved');
});
