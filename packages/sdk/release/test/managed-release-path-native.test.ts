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
import { unitOf } from './fixtures/real-systemd-release-run.ts';
import {
  expectServing,
  publish,
  release,
  releasePathHost,
} from './fixtures/release-path-host.ts';

/*
 * A release of a deployment whose role runs under the host's real systemd as an account without
 * root, carried out by the engine from the repository to an answering process: the first release,
 * an update on top and a rollback to the first, each run in a process of its own under the file
 * creation mask an operator's shell may hand it. Nothing of the release tree is made by the test:
 * the runtime root, the checkout, the build output and the state are the engine's.
 */

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);

async function verifyManagedReleaseUnderMask(mask: '077' | '022'): Promise<void> {
  const host = await releasePathHost();
  const unit = unitOf(host.config.probe);
  await adoptProbeUnits([unit]);
  try {
    const first = await git(host.publisherRoot, 'rev-parse', 'HEAD');
    await release(host, mask, 'bootstrap', first);
    await expectServing(host, first, 'first');

    const second = await publish(host, 'second');
    await release(host, mask, 'update', second);
    await expectServing(host, second, 'second');

    await release(host, mask, 'rollback', first, { expectedCurrent: second });
    await expectServing(host, first, 'first');
  } finally {
    await removeProbeUnits([unit]);
  }
}

nativeTest(
  'a release under umask 077 and 022 serves, updates and rolls back a role running without root',
  async () => {
    await verifyManagedReleaseUnderMask('077');
    await verifyManagedReleaseUnderMask('022');
  },
  900_000,
);
