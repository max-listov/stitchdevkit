import { expect, test } from 'bun:test';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { upDevStand } from '../src/dev-stand/lifecycle.ts';
import { downDevStand } from '../src/dev-stand/lifecycle-down.ts';
import { createMockHost } from './fixtures/dev-stand-launcher-host.ts';

const unitOf = (id: string) => `boot-${id}-dev.service`;

/*
 * A stop lasts until the next boot unless it is asked to last longer: `down` stops a role now,
 * `down --persist` also turns its start at boot off, and only `up` of that role turns it on again.
 * Reconciling the stand for another role's `up` leaves the switch where it is, so a role kept
 * down does not come back with the next reboot after somebody started its neighbour.
 */
test('a role stopped to stay down stays off at boot until it is started again', async () => {
  const host = await createMockHost();
  const declaration = defineDevStand({
    id: 'boot',
    roles: ['api', 'web'].map((id) => ({
      id,
      command: { executable: 'bun', args: ['run', id] },
      memoryPause: { mode: 'keep', reason: `${id} role` },
    })),
  });
  const boot = () =>
    host.systemctlCalls
      .filter((call) => call.args[0] === 'enable' || call.args[0] === 'disable')
      .map((call) => call.args.join(' '));
  const stand = {
    declaration,
    repoRoot: host.repoRoot,
    driver: host.driver,
    user: 'devuser',
  };

  await upDevStand(stand);
  /* Installing the stand enables what it installed; `up` enables what it started. */
  expect(boot()).toEqual([
    `enable -- ${unitOf('api')} ${unitOf('web')}`,
    `enable -- ${unitOf('api')} ${unitOf('web')}`,
  ]);

  host.systemctlCalls.length = 0;
  const now = await downDevStand({ ...stand, roles: ['web'] });
  expect(now.offAtBoot).toEqual([]);
  expect(boot()).toEqual([]);

  await upDevStand({ ...stand, roles: ['web'] });
  host.systemctlCalls.length = 0;
  const kept = await downDevStand({ ...stand, roles: ['web'], persist: true });
  expect(kept.offAtBoot).toEqual([unitOf('web')]);
  expect(boot()).toEqual([`disable -- ${unitOf('web')}`]);

  host.systemctlCalls.length = 0;
  await upDevStand({ ...stand, roles: ['api'], apply: true });
  expect(boot()).toEqual([`enable -- ${unitOf('api')}`]);

  host.systemctlCalls.length = 0;
  await upDevStand({ ...stand, roles: ['web'] });
  expect(boot()).toEqual([`enable -- ${unitOf('web')}`]);
});
