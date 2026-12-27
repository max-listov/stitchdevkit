import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';
import {
  launchdAgentsDirectory,
  systemdUnitDirectory,
} from '../src/host-apps/job-directories.ts';
import { readNodeDevStands } from '../src/node/dev-stands/read.ts';
import { baseProfile } from './fixtures/node-profile-file.ts';

const tempRoot = temporaryRoots();

/** A node staged under a root of its own, with one stand. */
async function stagedNode(stand: string) {
  const root = await tempRoot(`staged-node-${stand}-`);
  const project = path.join(root, 'projects', stand);
  const stateRoot = path.join(root, 'var/lib/stitchdevkit/apps');
  const profileFile = path.join(root, 'etc/stitchdevkit/profile.json');
  const units = path.join(root, 'etc/systemd/system');
  for (const folder of [project, stateRoot, path.dirname(profileFile), units])
    await mkdir(folder, { recursive: true });
  await writeFile(profileFile, JSON.stringify({ ...baseProfile, stateRoot }));
  await writeFile(
    path.join(units, `${stand}-api-dev.service`),
    ownedByStand(
      ['[Unit]', 'Description=Demo', '[Service]', 'ExecStart=/usr/bin/true'],
      stand,
      'api',
      project,
    ).contents,
  );
  return { root, profileFile };
}

/*
 * `node-dev-stand status` read the units of the machine whatever root it was given: a staged node answered with the
 * stands of its host and walked their build caches, a minute on a busy one.
 */
test('the stands of a staged node are those of its root, by its profile and by the environment', async () => {
  const [first, second] = await Promise.all([stagedNode('first'), stagedNode('second')]);
  const read = await readNodeDevStands({ profileFile: first.profileFile });
  expect(read.stands.map(({ id }) => id)).toEqual(['first']);
  const command = await runProcess(
    [
      process.execPath,
      path.join(import.meta.dir, '../src/node/dev-stands/cli.ts'),
      'status',
      '--json',
    ],
    second.root,
    { environmentWith: { [NODE_ROOT_ENVIRONMENT]: second.root } },
  );
  expect(command.exitCode, command.stderr).toBe(0);
  expect(JSON.parse(command.stdout).stands.map(({ id }: { id: string }) => id)).toEqual([
    'second',
  ]);
});

test('the folder of the jobs belongs to the root of the profile, and is unknown for a profile elsewhere', () => {
  const staged = '/srv/staged';
  const linux = `${staged}/etc/stitchdevkit/profile.json`;
  const units = `${staged}/etc/systemd/system`;
  expect(systemdUnitDirectory({ profileFile: linux })).toBe(units);
  expect(systemdUnitDirectory({ targetRoot: staged, profileFile: '/other.json' })).toBe(
    units,
  );
  expect(systemdUnitDirectory({ profileFile: '/etc/stitchdevkit/profile.json' })).toBe(
    '/etc/systemd/system',
  );
  expect(systemdUnitDirectory({ profileFile: '/other.json' })).toBeNull();
  expect(systemdUnitDirectory({ profileFile: linux, systemdUnitDir: null })).toBeNull();

  const home = '/Users/example-user';
  const agents = `${home}/Library/LaunchAgents`;
  expect(
    launchdAgentsDirectory({
      profileFile: `${home}/.config/stitchdevkit/profile.json`,
    }),
  ).toBe(agents);
  /* A home without a profile lies under the root the test run has. */
  expect(launchdAgentsDirectory({ launchdHomeDir: home })).toEndWith(agents);
  expect(launchdAgentsDirectory({ profileFile: '/other.json' })).toBeNull();
  expect(
    launchdAgentsDirectory({ launchdHomeDir: home, launchdAgentsDir: null }),
  ).toBeNull();
});
