import { expect, test } from 'bun:test';
import {
  applyNodeTrafficSwitch,
  trafficSwitchAssetOf,
} from '../src/host-apps/install/traffic-switch.ts';
import { parseHostAppsInstallOptions } from '../src/host-apps/install-cli-options.ts';
import type { TrafficSwitchApplyOutcome } from '../src/traffic-switch/node-install.ts';
import { trafficSwitchNodeLayout } from '../src/traffic-switch/node-layout.ts';
import { TrafficSwitchInstallRefusal } from '../src/traffic-switch/node-systemctl.ts';

/*
 * The installer takes the switch asset the updater hands it, both flags or neither, and after the
 * node's own install brings the switch to the node's declaration; a refusal there is said and
 * leaves the proved install standing.
 */

const SHA = 'a'.repeat(64);

test('the asset flags travel together and name the version through the asset', () => {
  const options = parseHostAppsInstallOptions([
    '--traffic-switch-asset',
    '/suite/devkit-switch-1.2.3-linux-amd64',
    '--traffic-switch-sha256',
    SHA,
  ]);
  expect(
    trafficSwitchAssetOf({
      asset: options.trafficSwitchAsset,
      sha256: options.trafficSwitchSha256,
    }),
  ).toEqual({
    path: '/suite/devkit-switch-1.2.3-linux-amd64',
    sha256: SHA,
    version: '1.2.3',
  });
  expect(trafficSwitchAssetOf({ asset: undefined, sha256: undefined })).toBeNull();
  expect(() => trafficSwitchAssetOf({ asset: '/suite/x', sha256: undefined })).toThrow(
    'are given together',
  );
  expect(() => trafficSwitchAssetOf({ asset: '/suite/x', sha256: SHA })).toThrow(
    'is not named devkit-switch-<version>-linux-<arch>',
  );
  expect(() =>
    parseHostAppsInstallOptions(['--traffic-switch-sha256', 'not-a-digest']),
  ).toThrow();
});

test('the switch is applied only to the running Linux system, and a refusal is said, not thrown', async () => {
  const lines: string[] = [];
  const calls: string[] = [];
  const apply = async (): Promise<TrafficSwitchApplyOutcome> => {
    calls.push('apply');
    return { action: 'installed', version: '1.2.3' };
  };
  await applyNodeTrafficSwitch({
    platform: 'darwin',
    targetRoot: undefined,
    asset: null,
    apply,
    say: (line) => lines.push(line),
  });
  await applyNodeTrafficSwitch({
    platform: 'linux',
    targetRoot: '/staged',
    asset: null,
    apply,
    say: (line) => lines.push(line),
  });
  /* The root of a test run is its own node (`DEVKIT_NODE_ROOT`): an installer that names none works there. */
  await applyNodeTrafficSwitch({
    platform: 'linux',
    targetRoot: undefined,
    asset: null,
    apply,
    say: (line) => lines.push(line),
  });
  expect(trafficSwitchNodeLayout().targetRoot).not.toBe('/');
  expect(calls).toEqual([]);
  await applyNodeTrafficSwitch({
    platform: 'linux',
    targetRoot: '/',
    asset: null,
    apply,
    say: (line) => lines.push(line),
  });
  await applyNodeTrafficSwitch({
    platform: 'linux',
    targetRoot: '/',
    asset: null,
    apply: async () => {
      throw new TrafficSwitchInstallRefusal(
        'traffic-switch-asset-missing',
        'declared without an asset',
        'update from a signed release',
      );
    },
    say: (line) => lines.push(line),
  });
  expect(lines).toEqual([
    'traffic-switch: installed 1.2.3',
    'traffic-switch: refused traffic-switch-asset-missing: declared without an asset. update from a signed release',
  ]);
});

test('legacy migration outcome and unreachable refusal are reported without throwing', async () => {
  const lines: string[] = [];
  const apply = async (): Promise<TrafficSwitchApplyOutcome> => ({
    action: 'installed',
    version: '1.2.3',
  });
  await applyNodeTrafficSwitch({
    platform: 'linux',
    targetRoot: '/',
    asset: null,
    apply,
    migrate: async () => ({
      migrated: [{ from: 'primary-production-api', to: 'shop-primary-production-api' }],
    }),
    say: (line) => lines.push(line),
  });
  await applyNodeTrafficSwitch({
    platform: 'linux',
    targetRoot: '/',
    asset: null,
    apply,
    migrate: async () => {
      throw new Error('traffic-switch-unreachable');
    },
    say: (line) => lines.push(line),
  });
  expect(lines).toEqual([
    'traffic-switch: installed 1.2.3',
    'traffic-switch: migrated 1 legacy service(s): primary-production-api -> shop-primary-production-api',
    'traffic-switch: installed 1.2.3',
    'traffic-switch: legacy migration skipped (traffic-switch-unreachable)',
  ]);
});
