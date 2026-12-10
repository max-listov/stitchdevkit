import { expect } from 'bun:test';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  adoptProbeUnits,
  removeProbeUnits,
} from '../../../../test/fixtures/probe-units.ts';
import { unitProperty } from './fixtures/real-systemd-release.ts';
import { RELEASE_PATH_ROLE, unitOf } from './fixtures/real-systemd-release-run.ts';
import {
  expectServing,
  health,
  publish,
  release,
  releasePathHost,
} from './fixtures/release-path-host.ts';

/*
 * Who may enter a deployment as its releases come and go, on the host's real systemd: a release
 * whose units run as another group, rehearsed and then activated beside one that serves, and a
 * release made from an artifact built on a machine whose file creation mask was `077`.
 */

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);

/** A group `nobody` is not in and neither foreign account of the barrier check is. */
const SECOND_GROUP = 'users';

async function groupOf(directory: string): Promise<number> {
  return (await stat(directory)).gid;
}

nativeTest(
  'a release under another group takes the deployment only when it is activated, and a rollback gives it back',
  async () => {
    const host = await releasePathHost();
    const unit = unitOf(host.config.probe);
    const runtimeRoot = host.config.runtimeRoot;
    await adoptProbeUnits([unit]);
    try {
      const first = await git(host.publisherRoot, 'rev-parse', 'HEAD');
      await release(host, '022', 'bootstrap', first);
      await expectServing(host, first, 'first');
      const servingGroup = await groupOf(runtimeRoot);

      const second = await publish(host, 'second');
      /* Rehearsed under the other group: the serving release keeps its state. */
      await release(host, '022', 'rehearse', second, { group: SECOND_GROUP });
      expect(await groupOf(runtimeRoot)).toBe(servingGroup);
      expect(await groupOf(path.join(runtimeRoot, 'state'))).toBe(servingGroup);
      await expectServing(host, first, 'first');

      await release(host, '022', 'update', second, { group: SECOND_GROUP });
      expect(await unitProperty(unit, 'Group')).toBe(SECOND_GROUP);
      await expectServing(host, second, 'second');
      expect(await groupOf(path.join(runtimeRoot, 'state/runtime'))).not.toBe(
        servingGroup,
      );

      /*
       * Rolled back with the first release's own declaration (the engine refuses a rollback whose
       * declaration is not the release's): its unit runs again, and the deployment is given back
       * to its group, which the rollback read from that unit.
       */
      await release(host, '022', 'rollback', first, { expectedCurrent: second });
      expect(await unitProperty(unit, 'Group')).toBe('nogroup');
      await expectServing(host, first, 'first');
      expect((await health(host)).write).toBe('ok');
      for (const directory of ['', 'state', 'state/runtime', 'state/runtime/releases'])
        expect(await groupOf(path.join(runtimeRoot, directory))).toBe(servingGroup);
    } finally {
      await removeProbeUnits([unit]);
    }
  },
  900_000,
);

nativeTest(
  'a release made from an artifact built under umask 077 runs its role without root',
  async () => {
    const host = await releasePathHost();
    const unit = unitOf(host.config.probe);
    await adoptProbeUnits([unit]);
    try {
      const first = await git(host.publisherRoot, 'rev-parse', 'HEAD');
      const artifact = path.join(host.root, 'artifact');
      await release(host, '077', 'pack', first, {
        artifact,
        builderRoot: path.join(host.root, 'builder'),
      });
      /* What travels: the build output with the builder's mask, readable by its owner alone. */
      expect(
        (await stat(path.join(artifact, 'dist', `${RELEASE_PATH_ROLE}.js`))).mode & 0o777,
      ).toBe(0o600);

      await release(host, '022', 'bootstrap', first, { artifact });
      await expectServing(host, first, 'first');
      expect(
        (
          await stat(
            path.join(
              host.config.runtimeRoot,
              'releases',
              first,
              'dist',
              `${RELEASE_PATH_ROLE}.js`,
            ),
          )
        ).mode & 0o777,
      ).toBe(0o644);
    } finally {
      await removeProbeUnits([unit]);
    }
  },
  900_000,
);
