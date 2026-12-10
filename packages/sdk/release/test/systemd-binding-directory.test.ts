import { expect, test } from 'bun:test';
import { chmod, mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createSystemdHostDriver,
  SYSTEMD_BINDING_DIRECTORY_MODE,
  systemdBindingEnvironmentFile,
} from '../src/adapters/systemd-host-driver.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * `state/runtime/systemd` holds the binding environment of every process. Only root reads it, so
 * its mode is the driver's and not the umask's: a release under `022` used to leave it `0o755`,
 * listable by every account that could reach it.
 */

const tempRoot = temporaryRoots();

async function contextOf(stateRoot: string): Promise<ReleaseProcessContext> {
  const fixture = await createReleaseFixture();
  return {
    project: fixture.project,
    sha: fixture.sha,
    releaseRoot: path.join(fixture.runtimeRoot, 'releases', fixture.sha),
    currentLink: path.join(fixture.runtimeRoot, 'current'),
    stateRoot,
  };
}

test('the driver makes the bindings directory with its own mode', async () => {
  const stateRoot = await tempRoot('devkit-binding-directory-');
  const driver = createSystemdHostDriver();
  await driver.writeBinding(await contextOf(stateRoot), 'web', { PORT: '3000' });
  const binding = systemdBindingEnvironmentFile(stateRoot, 'web');
  expect((await stat(path.dirname(binding))).mode & 0o777).toBe(
    SYSTEMD_BINDING_DIRECTORY_MODE,
  );
  expect(SYSTEMD_BINDING_DIRECTORY_MODE & 0o007).toBe(0);
  expect((await stat(binding)).mode & 0o777).toBe(0o600);
});

test('the driver narrows a bindings directory an earlier release left listable', async () => {
  const stateRoot = await tempRoot('devkit-binding-directory-');
  const directory = path.dirname(systemdBindingEnvironmentFile(stateRoot, 'web'));
  /* What a release under umask 022 made of it with a plain mkdir. */
  await mkdir(directory, { recursive: true });
  await chmod(directory, 0o755);
  const driver = createSystemdHostDriver();
  await driver.writeBinding(await contextOf(stateRoot), 'web', { PORT: '3000' });
  expect((await stat(directory)).mode & 0o777).toBe(SYSTEMD_BINDING_DIRECTORY_MODE);
  expect(await readdir(directory)).toEqual(['web.environment']);
});
