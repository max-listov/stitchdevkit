import { expect, test } from 'bun:test';
import { getReleaseProcessBindingEnvironment } from '../src/contract/environment.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

test('explicit state paths survive binding and cannot steal reserved identity names', async () => {
  const fixture = await createReleaseFixture();
  const original = fixture.project.processes[0];
  if (!original) throw new Error('fixture process missing');
  const project = boundReleaseProject({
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
  const invalid = boundReleaseProject({
    ...project,
    processes: [
      { ...original, statePathsEnv: { DEVKIT_RELEASE_SHA: '/srv/example/temp' } },
    ],
  });
  expect(() =>
    getReleaseProcessBindingEnvironment(invalid, original.name, input),
  ).toThrow('reserved');
  const conflicting = boundReleaseProject({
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
