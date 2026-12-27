import { expect } from 'bun:test';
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
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { runFiniteCommand } from '../../src/command.ts';
import { buildSliceName } from '../src/build/build-resource-host.ts';
import { createSystemdRuntimeAdapter } from '../src/runtime/driver/systemd-driver.ts';
import { managedLogNamespace } from '../src/supervisor/systemd-boot-binding.ts';
import { unitProperty } from './fixtures/real-systemd-release.ts';
import { unitOf } from './fixtures/real-systemd-release-run.ts';
import {
  expectServing,
  publish,
  release,
  releasePathHost,
} from './fixtures/release-path-host.ts';

/*
 * The release path of a deployment declared through the managed preset, on the host's real
 * systemd, with its role running as an account without root: what the preset adds to a unit — its
 * sandbox, its policy, its own journal namespace with a journald instance of its own — is what a
 * first release, an update and a rollback install and run, and the role's output is read back the
 * way the node reads it.
 */

const nativeTest = testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    needs.systemd(),
    needs.command('systemctl'),
    needs.command('journalctl'),
  ),
);

/** What the node's reader returns of the unit's journal, as `apps logs` reads it. */
async function roleLog(unit: string): Promise<string[]> {
  const adapter = createSystemdRuntimeAdapter({
    nodeId: 'probe-node',
    bootId: async () => 'probe-boot',
    command: runFiniteCommand,
  });
  if (!adapter.readLog) throw new Error('the systemd adapter reads no log');
  const slice = await adapter.readLog({
    target: { kind: 'systemd', domain: 'system', osUid: null, unit },
    stream: 'combined',
    maxBytes: 65_536,
    maxLines: 200,
    signal: AbortSignal.timeout(30_000),
  });
  if (slice.status !== 'live' && slice.status !== 'ended')
    throw new Error(`the role's log is not readable: ${JSON.stringify(slice)}`);
  return slice.lines;
}

async function expectLogged(unit: string, line: string): Promise<void> {
  await until(
    async () => (await roleLog(unit)).some((logged) => logged.includes(line)),
    30_000,
    `the role's journal holds "${line}"`,
  );
}

nativeTest(
  'a managed application runs as an account without root through a first release, an update and a rollback, and its log is read back',
  async () => {
    const host = await releasePathHost({ preset: true });
    const unit = unitOf(host.config.probe);
    await adoptProbeUnits([unit]);
    try {
      const first = await git(host.publisherRoot, 'rev-parse', 'HEAD');
      await release(host, '077', 'bootstrap', first);
      await expectServing(host, first, 'first');
      /* The unit is the preset's: its own journal namespace, the sandbox, the account. */
      expect(await unitProperty(unit, 'LogNamespace')).toBe(managedLogNamespace(unit));
      expect(await unitProperty(unit, 'ProtectSystem')).toBe('strict');
      expect(await unitProperty(unit, 'User')).toBe('nobody');
      await expectLogged(unit, 'serving first');
      /*
       * The role's handshake, declared through the preset: the unit waited for the message, which
       * the application sent itself as the unit's main process, and the release counted it started.
       */
      expect(await unitProperty(unit, 'Type')).toBe('notify');
      expect(await unitProperty(unit, 'NotifyAccess')).toBe('main');
      await expectLogged(unit, 'notify sent');

      const second = await publish(host, 'second');
      await release(host, '077', 'update', second);
      await expectServing(host, second, 'second');
      await expectLogged(unit, 'serving second');

      await release(host, '077', 'rollback', first, { expectedCurrent: second });
      await expectServing(host, first, 'first');
      /* The rolled-back role's own line, after the update's: the journal followed the unit. */
      await until(
        async () =>
          (await roleLog(unit)).filter((line) => line.includes('serving first')).length >=
          2,
        30_000,
        'the rolled-back role logged again',
      );
    } finally {
      await removeProbeUnits([unit]);
      /* The build slice of this node's state root; the product sweeps it only once it is old. */
      await runProcess(
        ['systemctl', 'stop', '--', buildSliceName(host.config.nodeStateRoot)],
        '/',
      );
    }
  },
  900_000,
);
