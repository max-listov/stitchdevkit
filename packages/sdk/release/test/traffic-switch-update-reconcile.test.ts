import { describe, expect } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { needs, testRequiring } from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { NODE_SETTINGS_FILE } from '../src/node/settings/places.ts';
import { nodeSurfaceHoldPath } from '../src/node/update/hold.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import type {
  TrafficSwitchApplyOutcome,
  TrafficSwitchAsset,
} from '../src/traffic-switch/node-install.ts';
import {
  renderTrafficSwitchUnits,
  type TrafficSwitchNodePolicy,
  trafficSwitchNodeLayout,
} from '../src/traffic-switch/node-layout.ts';
import {
  createGithubSwitchNode,
  startSignedGithubSwitchRelease,
  verifiedProof,
} from './fixtures/github-release-switch.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const roots = temporaryRoots();
const linuxOnly = testRequiring(needs.linux());
const VERSION = '9.4.0';

describe('same-version github-releases update reconciles the traffic switch', () => {
  linuxOnly(
    'installs a newly declared switch without downloading or reinstalling the DevKit archive, and stays idle without a declaration',
    async () => {
      const switchBytes = new TextEncoder().encode('signed-switch-9.4.0');
      const switchSha = sha256Hex(switchBytes);
      const release = await startSignedGithubSwitchRelease({
        roots,
        version: VERSION,
        signedSwitch: switchBytes,
      });
      try {
        const node = await createGithubSwitchNode({
          roots,
          installedVersion: VERSION,
          publicKeyFile: release.publicKeyFile,
          apiBaseUrl: release.apiBaseUrl,
        });
        const layout = trafficSwitchNodeLayout({ targetRoot: node.targetRoot });
        let surfaceApplyCalls = 0;
        let socketStateCalls = 0;
        const switchApplyCalls: Array<{
          asset: TrafficSwitchAsset | null;
          bytes: Uint8Array | null;
        }> = [];
        const baseApply = async () => {
          surfaceApplyCalls += 1;
          return { ok: true, detail: 'must not run' };
        };
        const recordSwitchApply =
          (outcome: TrafficSwitchApplyOutcome) =>
          async (input: { asset: TrafficSwitchAsset | null }) => {
            const bytes = input.asset
              ? new Uint8Array(await readFile(input.asset.path))
              : null;
            switchApplyCalls.push({ asset: input.asset, bytes });
            return outcome;
          };

        /* 1. Negative control: without a declaration, stays current without downloads or systemctl. */
        const undeclared = await runNodeUpdate({
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
          euid: 0,
          request: { mode: 'apply' },
          apply: baseApply,
          verify: async () => verifiedProof(VERSION),
          trafficSwitch: {
            layout,
            apply: recordSwitchApply({ action: 'installed', version: VERSION }),
            socketState: async () => {
              socketStateCalls += 1;
              return 'active';
            },
          },
        });
        expect(undeclared.status).toBe('current');
        expect(undeclared.selfVerification).toBe('verified');
        expect(surfaceApplyCalls).toBe(0);
        expect(socketStateCalls).toBe(0);
        expect(switchApplyCalls).toHaveLength(0);
        expect(release.requested).not.toContain(`/assets/${release.archiveName}`);
        expect(release.requested).not.toContain(`/assets/${release.switchName}`);

        /* 2. Staged targetRoot without explicit layout ignores switch declaration on the target. */
        await mkdir(layout.settingsDirectory, { recursive: true });
        const policy: TrafficSwitchNodePolicy = {
          listen: '127.0.0.1:18080',
        };
        await writeNodeSettings(layout.settingsDirectory, {
          'traffic-switch': { listen: '127.0.0.1:18080' },
        });
        const staged = await runNodeUpdate({
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
          euid: 0,
          request: { mode: 'apply' },
          apply: baseApply,
          verify: async () => verifiedProof(VERSION),
        });
        expect(staged.status).toBe('current');
        expect(release.requested).not.toContain(`/assets/${release.switchName}`);

        /* 3. Check mode reports available without downloading or applying. */
        release.requested.length = 0;
        const checked = await runNodeUpdate({
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
          euid: 0,
          request: { mode: 'check' },
          verify: async () => verifiedProof(VERSION),
          trafficSwitch: {
            layout,
            apply: recordSwitchApply({ action: 'installed', version: VERSION }),
          },
        });
        expect(checked.status).toBe('available');
        expect(checked.detail).toContain('declared traffic switch is not installed');
        expect(switchApplyCalls).toHaveLength(0);
        expect(release.requested).not.toContain(`/assets/${release.switchName}`);

        /* 4. Apply downloads only the switch asset and invokes applyTrafficSwitchNode. */
        release.requested.length = 0;
        const installed = await runNodeUpdate({
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
          euid: 0,
          request: { mode: 'apply' },
          apply: baseApply,
          verify: async () => verifiedProof(VERSION),
          trafficSwitch: {
            layout,
            apply: recordSwitchApply({ action: 'installed', version: VERSION }),
          },
        });
        expect(installed.status).toBe('updated');
        expect(installed.selfVerification).toBe('verified');
        expect(installed.detail).toContain(`traffic-switch: installed ${VERSION}`);
        expect(surfaceApplyCalls).toBe(0);
        expect(release.requested).toContain(`/assets/${release.switchName}`);
        expect(release.requested).not.toContain(`/assets/${release.archiveName}`);
        expect(switchApplyCalls).toHaveLength(1);
        expect(switchApplyCalls[0]?.asset).toMatchObject({
          sha256: switchSha,
          version: VERSION,
        });
        expect(switchApplyCalls[0]?.bytes).toEqual(switchBytes);

        /* 5. Materialized binary + matching units + active sockets returns current with no download. */
        await mkdir(path.dirname(layout.binary), { recursive: true });
        await writeFile(layout.binary, switchBytes);
        await mkdir(layout.unitDirectory, { recursive: true });
        for (const unit of renderTrafficSwitchUnits(layout, policy)) {
          await writeFile(unit.file, unit.text);
        }
        release.requested.length = 0;
        switchApplyCalls.length = 0;
        const converged = await runNodeUpdate({
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
          euid: 0,
          request: { mode: 'apply' },
          apply: baseApply,
          verify: async () => verifiedProof(VERSION),
          trafficSwitch: {
            layout,
            apply: recordSwitchApply({ action: 'unchanged', version: VERSION }),
            socketState: async () => 'active',
          },
        });
        expect(converged.status).toBe('current');
        expect(switchApplyCalls).toHaveLength(0);
        expect(release.requested).not.toContain(`/assets/${release.switchName}`);

        /* 6. Changed declaration updates units without re-downloading the matching binary. */
        await writeNodeSettings(layout.settingsDirectory, {
          'traffic-switch': { listen: '127.0.0.1:18081' },
        });
        release.requested.length = 0;
        const unitUpdated = await runNodeUpdate({
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
          euid: 0,
          request: { mode: 'apply' },
          apply: baseApply,
          verify: async () => verifiedProof(VERSION),
          trafficSwitch: {
            layout,
            apply: recordSwitchApply({ action: 'updated', version: VERSION }),
          },
        });
        expect(unitUpdated.status).toBe('updated');
        expect(release.requested).not.toContain(`/assets/${release.switchName}`);
        expect(switchApplyCalls).toHaveLength(1);
        expect(switchApplyCalls[0]?.asset).toBeNull();

        /* 7. Inactive socket triggers apply without re-downloading the binary. */
        await writeNodeSettings(layout.settingsDirectory, {
          'traffic-switch': { listen: '127.0.0.1:18080' },
        });
        release.requested.length = 0;
        switchApplyCalls.length = 0;
        const socketStarted = await runNodeUpdate({
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
          euid: 0,
          request: { mode: 'apply' },
          apply: baseApply,
          verify: async () => verifiedProof(VERSION),
          trafficSwitch: {
            layout,
            apply: recordSwitchApply({ action: 'unchanged', version: VERSION }),
            socketState: async (unit) =>
              unit === `${layout.unit}.socket` ? 'inactive' : 'active',
          },
        });
        expect(socketStarted.status).toBe('updated');
        expect(release.requested).not.toContain(`/assets/${release.switchName}`);
        expect(switchApplyCalls).toHaveLength(1);
        expect(switchApplyCalls[0]?.asset).toBeNull();

        /* 8. Stale binary digest downloads the switch asset again. */
        await writeFile(layout.binary, new TextEncoder().encode('older-switch-bytes'));
        release.requested.length = 0;
        switchApplyCalls.length = 0;
        const binaryUpdated = await runNodeUpdate({
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
          euid: 0,
          request: { mode: 'apply' },
          apply: baseApply,
          verify: async () => verifiedProof(VERSION),
          trafficSwitch: {
            layout,
            apply: recordSwitchApply({ action: 'updated', version: VERSION }),
          },
        });
        expect(binaryUpdated.status).toBe('updated');
        expect(release.requested).toContain(`/assets/${release.switchName}`);
        expect(switchApplyCalls).toHaveLength(1);
        expect(switchApplyCalls[0]?.bytes).toEqual(switchBytes);

        /* 9. Removing the declaration removes the switch without downloading anything. */
        await writeNodeSettings(layout.settingsDirectory, {
          'traffic-switch': undefined,
        });
        release.requested.length = 0;
        switchApplyCalls.length = 0;
        const removed = await runNodeUpdate({
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
          euid: 0,
          request: { mode: 'apply' },
          apply: baseApply,
          verify: async () => verifiedProof(VERSION),
          trafficSwitch: {
            layout,
            apply: recordSwitchApply({ action: 'removed', version: null }),
          },
        });
        expect(removed.status).toBe('updated');
        expect(removed.detail).toContain('traffic-switch: removed');
        expect(release.requested).not.toContain(`/assets/${release.switchName}`);
        expect(switchApplyCalls).toHaveLength(1);
        expect(switchApplyCalls[0]?.asset).toBeNull();
      } finally {
        release.close();
      }
    },
  );

  linuxOnly(
    'surfaces unreadable declaration, missing release asset and hold refusals cleanly',
    async () => {
      const noAssetRelease = await startSignedGithubSwitchRelease({
        roots,
        version: VERSION,
        signedSwitch: null,
      });
      try {
        const node = await createGithubSwitchNode({
          roots,
          installedVersion: VERSION,
          publicKeyFile: noAssetRelease.publicKeyFile,
          apiBaseUrl: noAssetRelease.apiBaseUrl,
        });
        const layout = trafficSwitchNodeLayout({ targetRoot: node.targetRoot });
        await mkdir(layout.settingsDirectory, { recursive: true });

        /* 1. Unreadable declaration fails with traffic-switch-policy-unreadable via real applyTrafficSwitchNode. */
        const settingsFile = path.join(layout.settingsDirectory, NODE_SETTINGS_FILE);
        await writeFile(settingsFile, '{not-json');
        const badPolicy = await runNodeUpdate({
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
          euid: 0,
          request: { mode: 'apply' },
          verify: async () => verifiedProof(VERSION),
          trafficSwitch: { layout },
        });
        expect(badPolicy.status).toBe('failed');
        expect(badPolicy.detail).toBe(
          'node-update-traffic-switch-failed: traffic-switch-policy-unreadable',
        );

        /* 2. Valid declaration when release lists no switch asset reports it on check and refuses on apply. */
        await rm(settingsFile);
        await writeNodeSettings(layout.settingsDirectory, {
          'traffic-switch': { listen: '127.0.0.1:18082' },
        });
        const checked = await runNodeUpdate({
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
          euid: 0,
          request: { mode: 'check' },
          verify: async () => verifiedProof(VERSION),
          trafficSwitch: { layout },
        });
        expect(checked.status).toBe('available');
        expect(checked.detail).toContain('release carries no switch asset');
        const missingAsset = await runNodeUpdate({
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
          euid: 0,
          request: { mode: 'apply' },
          verify: async () => verifiedProof(VERSION),
          trafficSwitch: { layout },
        });
        expect(missingAsset.status).toBe('failed');
        expect(missingAsset.detail).toBe(
          'node-update-traffic-switch-failed: traffic-switch-asset-missing',
        );

        /* 3. Hold placed before reconciliation stops before invoking apply. */
        const held = await runNodeUpdate({
          platform: 'linux',
          targetRoot: node.targetRoot,
          homeDirectory: node.homeDirectory,
          euid: 0,
          request: { mode: 'apply' },
          verify: async () => {
            await writeFileAtomic(
              nodeSurfaceHoldPath(node.paths.stateRoot),
              JSON.stringify({
                schema: 'node-surface-hold/v1',
                heldAt: new Date().toISOString(),
                reason: 'maintenance window',
                version: VERSION,
              }),
            );
            return verifiedProof(VERSION);
          },
          trafficSwitch: { layout },
        });
        expect(held.status).toBe('held');
      } finally {
        noAssetRelease.close();
      }
    },
  );
});
