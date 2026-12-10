import { expect } from 'bun:test';
import { readFile } from 'node:fs/promises';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  adoptProbeUnits,
  removeProbeUnits,
} from '../../../../test/fixtures/probe-units.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  activateProbeRelease,
  prepareProbeRelease,
  probeDeployment,
  probeReport,
  unitProperty,
} from './fixtures/real-systemd-release.ts';

/*
 * A package version that renders a unit differently (a restart backoff, a start handshake) changes
 * the bytes of every unit it installs. What that costs a role the release does not touch, on the
 * host's real systemd: the deployment is first released with the default backoff (five steps),
 * then one role of it with another (three), so every unit the second renders differs.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);
const FIRST_SHA = '1'.repeat(40);
const SECOND_SHA = '2'.repeat(40);
const ROLES = [{ name: 'api' }, { name: 'worker' }];

nativeTest(
  'a per-role release under a renderer that changed every unit restarts the selected role and leaves the other running on its own unit',
  async () => {
    const parent = await roots.under('/run', 'devkit-probe-runtime-');
    const probe = `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
    const before = await probeDeployment(parent, probe, ROLES);
    const after = await probeDeployment(parent, probe, ROLES, {
      policy: {
        memoryHigh: 'memory-max',
        memorySwap: 'disabled',
        tasksMax: 64,
        oomPolicy: 'stop',
        killMode: 'mixed',
        restart: {
          condition: 'always',
          delayMs: 200,
          backoff: { maxDelayMs: 1_600, steps: 3 },
        },
        startLimit: { intervalMs: 10_000, burst: 5 },
      },
    });
    const api = before.unitOf('api');
    const worker = before.unitOf('worker');
    await adoptProbeUnits([api, worker]);
    try {
      const first = await prepareProbeRelease(before, FIRST_SHA);
      await activateProbeRelease(before, first);
      const workerInvocation = await unitProperty(worker, 'InvocationID');
      const apiInvocation = await unitProperty(api, 'InvocationID');
      const workerUnit = await readFile(
        await unitProperty(worker, 'FragmentPath'),
        'utf8',
      );
      expect(await unitProperty(worker, 'RestartSteps')).toBe('5');

      const second = await prepareProbeRelease(after, SECOND_SHA);
      await activateProbeRelease(after, second, { selected: ['api'], retained: first });
      await until(
        async () => (await probeReport(after, 'api', SECOND_SHA)) !== null,
        15_000,
        'the api role of the second release reported',
      );

      /* The selected role runs the new release under the unit the new renderer wrote. */
      expect(await unitProperty(api, 'InvocationID')).not.toBe(apiInvocation);
      expect(await unitProperty(api, 'RestartSteps')).toBe('3');
      /*
       * The other one is the same process, from the same unit file: the release neither restarted
       * it nor rewrote its unit behind it, so the new directives reach it with its own next release.
       */
      expect(await unitProperty(worker, 'InvocationID')).toBe(workerInvocation);
      expect(await unitProperty(worker, 'ActiveState')).toBe('active');
      expect(await readFile(await unitProperty(worker, 'FragmentPath'), 'utf8')).toBe(
        workerUnit,
      );
      expect(await unitProperty(worker, 'RestartSteps')).toBe('5');
    } finally {
      await removeProbeUnits([api, worker]);
    }
  },
  120_000,
);
