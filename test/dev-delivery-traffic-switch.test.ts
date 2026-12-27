import { describe, expect, test } from 'bun:test';
import { mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { NODE_MULTICALL_BINARY } from '../packages/sdk/release/src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../packages/sdk/release/src/host-apps/paths.ts';
import type { NodeUpdateResult } from '../packages/sdk/release/src/node/update/contract.ts';
import {
  formatDevGenerationName,
  readNodeDevBuild,
} from '../packages/sdk/release/src/node/update/dev-build.ts';
import {
  type TrafficSwitchAsset,
  trafficSwitchAssetName,
} from '../packages/sdk/release/src/traffic-switch/node-install.ts';
import { trafficSwitchNodeLayout } from '../packages/sdk/release/src/traffic-switch/node-layout.ts';
import { writeNodeSettings } from '../packages/sdk/release/test/fixtures/node-settings.ts';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import {
  deliverDevBuildLocally,
  restoreLocalDevBuild,
} from '../scripts/dev-delivery/local-node.ts';
import type { PackedDevBuild } from '../scripts/dev-delivery/pack.ts';
import { writeNodeZone } from './fixtures/node-zone.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const VERSION = '0.298.0';
const SIGNED_VERSION = '0.297.0';

function makeBuild(workRoot: string, version: string, label: string): PackedDevBuild {
  const buildHash = sha256Hex(`switch-dev-${label}`);
  return {
    version,
    buildHash,
    generationName: formatDevGenerationName(version, buildHash),
    tarballName: `stitchdevkit-${version}.tgz`,
    tarballPath: path.join(workRoot, `stitchdevkit-${version}.tgz`),
    suiteRoot: workRoot,
    release: async () => {},
  };
}

function makeUpdateResult(version: string): NodeUpdateResult {
  return {
    schema: 'node-update/v1',
    operationId: crypto.randomUUID(),
    status: 'updated',
    mode: 'apply',
    fromVersion: VERSION,
    target: null,
    available: null,
    observedVersion: version,
    selfVerification: 'verified',
    proof: null,
    detail: `restored signed ${version}`,
    stage: 'self-verification',
    checkedAt: new Date().toISOString(),
    elapsedMs: 1,
    transferredBytes: 0,
  };
}

describe('dev delivery and restore traffic-switch reconciliation', () => {
  test('resolves a declared switch on Linux, skips it when undeclared or on Darwin, and fails closed on refusal or drift after recording dev-build.json', async () => {
    const workRoot = await tempRoot('dev-delivery-switch-local-');
    const targetRoot = path.join(workRoot, 'node');
    await writeNodeZone(targetRoot, 'inner\n');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await mkdir(paths.stateRoot, { recursive: true });
    await mkdir(path.join(paths.libraryRoot, SIGNED_VERSION), { recursive: true });
    await writeFile(
      path.join(paths.libraryRoot, SIGNED_VERSION, NODE_MULTICALL_BINARY),
      'signed-bytes',
    );
    const layout = trafficSwitchNodeLayout({ targetRoot });
    const build = makeBuild(workRoot, VERSION, 'one');
    const switchAsset: TrafficSwitchAsset = {
      path: path.join(workRoot, trafficSwitchAssetName(VERSION, 'amd64')),
      sha256: sha256Hex('fake-switch-binary'),
      version: VERSION,
    };

    const resolvedArches: string[] = [];
    const receivedAssets: Array<TrafficSwitchAsset | undefined> = [];
    let applyOutcome: string | undefined = 'absent';
    const fakeApply = async (applyInput: { trafficSwitch?: TrafficSwitchAsset }) => {
      receivedAssets.push(applyInput.trafficSwitch);
      return {
        ok: true,
        detail: 'candidate installation verified',
        ...(applyOutcome !== undefined ? { trafficSwitch: applyOutcome } : {}),
      };
    };
    const resolveTrafficSwitch = async (arch: 'amd64' | 'arm64') => {
      resolvedArches.push(arch);
      return switchAsset;
    };

    /* Negative control: undeclared switch never triggers a Go build. */
    const undeclared = await deliverDevBuildLocally({
      build,
      confirm: true,
      platform: 'linux',
      arch: 'x64',
      targetRoot,
      apply: fakeApply,
      resolveTrafficSwitch,
      trafficSwitchLayout: layout,
      assessTrafficSwitch: async () => ({ status: 'current' }),
    });
    expect(undeclared.status).toBe('delivered');
    expect(undeclared.trafficSwitch).toBeUndefined();
    expect(resolvedArches).toEqual([]);
    expect(receivedAssets).toEqual([undefined]);

    /* Declared switch on unsupported architecture fails before apply. */
    await mkdir(layout.settingsDirectory, { recursive: true });
    await writeNodeSettings(layout.settingsDirectory, {
      'traffic-switch': { listen: '127.0.0.1:8080' },
    });
    await expect(
      deliverDevBuildLocally({
        build,
        confirm: true,
        platform: 'linux',
        arch: 'riscv64',
        targetRoot,
        apply: fakeApply,
        resolveTrafficSwitch,
        trafficSwitchLayout: layout,
        assessTrafficSwitch: async () => ({ status: 'current' }),
      }),
    ).rejects.toThrow('traffic-switch-architecture-unknown: riscv64');

    /* Declared switch on Linux x64 resolves once and forwards the asset to apply. */
    applyOutcome = `updated ${VERSION}`;
    const delivered = await deliverDevBuildLocally({
      build,
      confirm: true,
      platform: 'linux',
      arch: 'x64',
      targetRoot,
      apply: fakeApply,
      resolveTrafficSwitch,
      trafficSwitchLayout: layout,
      assessTrafficSwitch: async ({ expectedSha256 }) => {
        expect(expectedSha256).toBe(switchAsset.sha256);
        return { status: 'current' };
      },
    });
    expect(resolvedArches).toEqual(['amd64']);
    expect(receivedAssets.at(-1)).toEqual(switchAsset);
    expect(delivered.trafficSwitch).toBe(`updated ${VERSION}`);

    /* Refusal from apps-install stderr fails delivery while preserving dev-build.json. */
    applyOutcome = 'refused traffic-switch-handover-failed: busy';
    await expect(
      deliverDevBuildLocally({
        build,
        confirm: true,
        platform: 'linux',
        arch: 'x64',
        targetRoot,
        apply: fakeApply,
        resolveTrafficSwitch,
        trafficSwitchLayout: layout,
        assessTrafficSwitch: async () => ({ status: 'current' }),
      }),
    ).rejects.toThrow(
      'dev-delivery-traffic-switch-failed: traffic-switch-handover-failed',
    );
    expect((await readNodeDevBuild(paths.stateRoot))?.buildHash).toBe(build.buildHash);

    /* Post-apply drift also fails delivery. */
    applyOutcome = `updated ${VERSION}`;
    await expect(
      deliverDevBuildLocally({
        build,
        confirm: true,
        platform: 'linux',
        arch: 'x64',
        targetRoot,
        apply: fakeApply,
        resolveTrafficSwitch,
        trafficSwitchLayout: layout,
        assessTrafficSwitch: async () => ({
          status: 'drifted',
          reason: 'version-differs',
          detail: 'installed traffic switch differs from the signed release asset',
          needsAsset: true,
        }),
      }),
    ).rejects.toThrow(
      'dev-delivery-traffic-switch-failed: installed traffic switch differs',
    );

    /* Darwin ignores traffic-switch declarations even when the file is present. */
    const darwinHome = path.join(workRoot, 'home');
    const darwinPaths = hostAppsPlatformPaths({
      platform: 'darwin',
      targetRoot,
      homeDirectory: darwinHome,
    });
    await mkdir(darwinPaths.stateRoot, { recursive: true });
    await mkdir(darwinPaths.libraryRoot, { recursive: true });
    const beforeDarwin = resolvedArches.length;
    const darwin = await deliverDevBuildLocally({
      build,
      confirm: true,
      platform: 'darwin',
      arch: 'arm64',
      targetRoot,
      homeDirectory: darwinHome,
      apply: fakeApply,
      resolveTrafficSwitch,
      trafficSwitchLayout: layout,
      assessTrafficSwitch: async () => {
        throw new Error('darwin must not assess linux traffic switch');
      },
    });
    expect(darwin.status).toBe('delivered');
    expect(resolvedArches.length).toBe(beforeDarwin);
  });

  test('dev:restore verifies that a declared switch matches the restored version and an undeclared node has no leftover files', async () => {
    const workRoot = await tempRoot('dev-delivery-switch-restore-');
    const targetRoot = path.join(workRoot, 'node');
    await writeNodeZone(targetRoot, 'inner\n');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await mkdir(paths.stateRoot, { recursive: true });
    await mkdir(path.join(paths.libraryRoot, SIGNED_VERSION), { recursive: true });
    await writeFile(
      path.join(paths.libraryRoot, SIGNED_VERSION, NODE_MULTICALL_BINARY),
      'signed-bytes',
    );
    await symlink(SIGNED_VERSION, path.join(paths.libraryRoot, 'current'));
    const layout = trafficSwitchNodeLayout({ targetRoot });
    const build = makeBuild(workRoot, VERSION, 'restore');

    const activateDev = async () => {
      await deliverDevBuildLocally({
        build,
        confirm: true,
        platform: 'linux',
        targetRoot,
        apply: async () => {
          const slotDir = path.join(paths.libraryRoot, build.generationName);
          await mkdir(slotDir, { recursive: true });
          await writeFile(path.join(slotDir, NODE_MULTICALL_BINARY), 'dev-bytes');
          const link = path.join(paths.libraryRoot, 'current');
          await symlink(build.generationName, `${link}.tmp`);
          await rename(`${link}.tmp`, link);
          return { ok: true, detail: 'ok' };
        },
      });
    };
    const runSigned = async () => {
      const link = path.join(paths.libraryRoot, 'current');
      await symlink(SIGNED_VERSION, `${link}.tmp`);
      await rename(`${link}.tmp`, link);
      return makeUpdateResult(SIGNED_VERSION);
    };

    /* Stale dev switch version after restore is refused. */
    await activateDev();
    await expect(
      restoreLocalDevBuild({
        confirm: true,
        platform: 'linux',
        targetRoot,
        runUpdate: runSigned,
        trafficSwitchLayout: layout,
        observeTrafficSwitch: async () => ({
          status: 'answering',
          listen: '127.0.0.1:8080',
          version: VERSION,
          services: [],
        }),
      }),
    ).rejects.toThrow(
      `dev-restore-traffic-switch-failed: declared traffic switch still reports ${VERSION}`,
    );
    expect(await readNodeDevBuild(paths.stateRoot)).toBeNull();

    /* Silent declared switch after restore is refused. */
    await activateDev();
    await expect(
      restoreLocalDevBuild({
        confirm: true,
        platform: 'linux',
        targetRoot,
        runUpdate: runSigned,
        trafficSwitchLayout: layout,
        observeTrafficSwitch: async () => ({
          status: 'silent',
          detail: 'connect ENOENT',
        }),
      }),
    ).rejects.toThrow(
      'dev-restore-traffic-switch-failed: declared traffic switch does not answer',
    );

    /* Undeclared node with leftover binary is refused; once removed it succeeds. */
    await mkdir(path.dirname(layout.binary), { recursive: true });
    await writeFile(layout.binary, 'leftover');
    await activateDev();
    await expect(
      restoreLocalDevBuild({
        confirm: true,
        platform: 'linux',
        targetRoot,
        runUpdate: runSigned,
        trafficSwitchLayout: layout,
        observeTrafficSwitch: async () => ({ status: 'undeclared' }),
      }),
    ).rejects.toThrow('dev-restore-traffic-switch-failed: traffic switch files remain');

    await rm(layout.binary);
    await activateDev();
    const removed = await restoreLocalDevBuild({
      confirm: true,
      platform: 'linux',
      targetRoot,
      runUpdate: runSigned,
      trafficSwitchLayout: layout,
      observeTrafficSwitch: async () => ({ status: 'undeclared' }),
    });
    expect(removed.status).toBe('restored');
    expect(removed.trafficSwitch).toBeUndefined();

    /* Matching restored signed version succeeds. */
    await activateDev();
    const matched = await restoreLocalDevBuild({
      confirm: true,
      platform: 'linux',
      targetRoot,
      runUpdate: runSigned,
      trafficSwitchLayout: layout,
      observeTrafficSwitch: async () => ({
        status: 'answering',
        listen: '127.0.0.1:8080',
        version: SIGNED_VERSION,
        services: [],
      }),
    });
    expect(matched.status).toBe('restored');
    expect(matched.trafficSwitch).toBe(`answering ${SIGNED_VERSION}`);
  });
});
