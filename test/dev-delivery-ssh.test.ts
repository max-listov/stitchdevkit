import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { NODE_MULTICALL_BINARY } from '../packages/sdk/release/src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../packages/sdk/release/src/host-apps/paths.ts';
import {
  formatDevGenerationName,
  isDevGenerationActive,
  NODE_DEV_BUILD_FILE,
  NodeDevBuildRecordSchema,
  readNodeDevBuild,
} from '../packages/sdk/release/src/node/update/dev-build.ts';
import {
  holdNodeSurface,
  readNodeSurfaceHold,
} from '../packages/sdk/release/src/node/update/hold.ts';
import { trafficSwitchAssetName } from '../packages/sdk/release/src/traffic-switch/node-install.ts';
import {
  TRAFFIC_SWITCH_POLICY_SCHEMA,
  trafficSwitchNodeLayout,
} from '../packages/sdk/release/src/traffic-switch/node-layout.ts';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import {
  deliverDevBuildLocally,
  resolveDevDeliveryPaths,
  restoreLocalDevBuild,
} from '../scripts/dev-delivery/local-node.ts';
import {
  deliverDevBuildViaSsh,
  inspectDevStatusViaSsh,
  restoreDevBuildViaSsh,
} from '../scripts/dev-delivery/ssh-node.ts';
import {
  buildSshDeliverScript,
  buildSshRestoreScript,
  SSH_REMOTE_RUNNER_FILE,
} from '../scripts/dev-delivery/ssh-scripts.ts';
import {
  createLocalSshNodeFixture,
  packFixtureDevTarball,
} from './dev-delivery-ssh-fixture.ts';
import { writeNodeZone } from './fixtures/node-zone.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

describe('dev delivery SSH single implementation', () => {
  test('resolves Darwin library root through hostAppsPlatformPaths (.../apps/bin, not .../apps/library)', () => {
    const direct = hostAppsPlatformPaths({
      platform: 'darwin',
      homeDirectory: '/Users/example-user',
      targetRoot: '/',
    });
    const resolved = resolveDevDeliveryPaths({
      platform: 'darwin',
      homeDirectory: '/Users/example-user',
      targetRoot: '/',
    });
    expect(resolved.paths).toEqual(direct);
    expect(resolved.paths.libraryRoot).toBe(
      '/Users/example-user/Library/Application Support/StitchDevKit/apps/bin',
    );
    expect(resolved.paths.libraryRoot).not.toContain('/apps/library');

    const stagedDirect = hostAppsPlatformPaths({
      platform: 'darwin',
      homeDirectory: '/Users/example-user',
      targetRoot: '/staged-root',
    });
    const stagedResolved = resolveDevDeliveryPaths({
      platform: 'darwin',
      homeDirectory: '/Users/example-user',
      targetRoot: '/staged-root',
    });
    expect(stagedResolved.paths).toEqual(stagedDirect);

    const hash = 'b'.repeat(64);
    const deliverScript = buildSshDeliverScript({
      remoteDir: '/tmp/stitchdevkit-devbuild-abc123',
      tarballName: 'stitchdevkit-0.297.0.tgz',
      version: '0.297.0',
      buildHash: hash,
      generationName: formatDevGenerationName('0.297.0', hash),
      allowProduction: false,
    });
    const restoreScript = buildSshRestoreScript({
      remoteDir: '/tmp/stitchdevkit-devbuild-abc123',
    });
    for (const script of [deliverScript, restoreScript]) {
      expect(script).not.toContain('apps/library');
      expect(script).not.toContain('grep');
      expect(script).toContain(SSH_REMOTE_RUNNER_FILE);
      expect(script.endsWith('\ndevkit status --json')).toBe(true);
    }
  });

  test('executes SSH deliver and restore end-to-end against a local shell fixture with guardrails, binary verification, hold preservation, and staging cleanup', async () => {
    const workRoot = await tempRoot('dev-delivery-ssh-exec-');
    const fixture = await createLocalSshNodeFixture(workRoot);
    const build1 = await packFixtureDevTarball(workRoot, '0.297.0', 'ssh1');
    const build2 = await packFixtureDevTarball(workRoot, '0.297.0', 'ssh2');
    const transport = fixture.transport;

    try {
      // Negative control: production profile refused via real readHostAppsProfile.
      await fixture.writeProfile('production', 'owned-prod');
      await expect(
        deliverDevBuildViaSsh({
          host: 'fixture-host',
          build: build1,
          confirm: true,
          allowProduction: false,
          ...transport,
        }),
      ).rejects.toThrow('dev-delivery-production-refused');
      expect(await readNodeDevBuild(fixture.paths.stateRoot)).toBeNull();

      // Positive control: a non-production profile containing the word "production" in nodeId is accepted.
      await fixture.writeProfile('development', 'not-production-host');
      const delivered1 = await deliverDevBuildViaSsh({
        host: 'fixture-host',
        build: build1,
        confirm: true,
        allowProduction: false,
        ...transport,
      });
      expect(delivered1.status).toBe('delivered');
      expect(delivered1.observedDevBuildHash).toBe(build1.buildHash);
      expect(await isDevGenerationActive(fixture.paths.libraryRoot)).toBe(true);
      const record1 = await readNodeDevBuild(fixture.paths.stateRoot);
      expect(record1?.previousReleaseVersion).toBe('0.297.0');
      expect(record1?.previousBinarySha256).toBe(fixture.signedSha256);
      expect(record1?.holdCreatedByDevDelivery).toBe(true);
      expect(record1?.sourceLabel).toBe('working-tree-ssh');
      expect(await readdir(fixture.remoteTmpRoot)).toEqual([]);

      // Negative control: a machine without a zone refuses even with --allow-production.
      await writeNodeZone(fixture.targetRoot, null);
      await expect(
        deliverDevBuildViaSsh({
          host: 'fixture-host',
          build: build2,
          confirm: true,
          allowProduction: true,
          ...transport,
        }),
      ).rejects.toThrow('node-zone-missing');

      // Positive control: an outer fleet node accepts SSH dev delivery and replaces the previous dev slot.
      await writeNodeZone(fixture.targetRoot, 'outer\n');
      const delivered2 = await deliverDevBuildViaSsh({
        host: 'fixture-host',
        build: build2,
        confirm: true,
        allowProduction: false,
        ...transport,
      });
      await writeNodeZone(fixture.targetRoot, 'inner\n');
      expect(delivered2.observedDevBuildHash).toBe(build2.buildHash);
      expect(
        await Bun.file(
          path.join(
            fixture.paths.libraryRoot,
            build1.generationName,
            NODE_MULTICALL_BINARY,
          ),
        ).exists(),
      ).toBe(false);
      const statusOverSsh = await inspectDevStatusViaSsh('fixture-host', {
        sshCommand: fixture.sshCommand,
        environment: fixture.environment,
      });
      expect(NodeDevBuildRecordSchema.parse(statusOverSsh.devBuild).buildHash).toBe(
        build2.buildHash,
      );

      // Negative control: tampered signed stitchdevkit-node binary refuses SSH restore.
      await writeFile(fixture.signedBinary, 'tampered-bytes', 'utf8');
      await expect(
        restoreDevBuildViaSsh({
          host: 'fixture-host',
          confirm: true,
          ...transport,
        }),
      ).rejects.toThrow('dev-restore-signed-binary-mismatch');
      await writeFile(fixture.signedBinary, fixture.signedBytes, 'utf8');

      // Negative control: failed devkit update restores the prior hold.
      await fixture.setFailUpdate(true);
      await expect(
        restoreDevBuildViaSsh({
          host: 'fixture-host',
          confirm: true,
          ...transport,
        }),
      ).rejects.toThrow('dev-restore-update-failed');
      expect(await readNodeSurfaceHold(fixture.paths.stateRoot)).not.toBeNull();
      await fixture.setFailUpdate(false);

      // Positive SSH restore clears dev-build.json, dev generations, and dev-created hold.
      const restored = await restoreDevBuildViaSsh({
        host: 'fixture-host',
        confirm: true,
        ...transport,
      });
      expect(restored.status).toBe('restored');
      expect(restored.hold).toBeNull();
      expect(await readNodeDevBuild(fixture.paths.stateRoot)).toBeNull();
      expect(await readNodeSurfaceHold(fixture.paths.stateRoot)).toBeNull();
      expect(await isDevGenerationActive(fixture.paths.libraryRoot)).toBe(false);
      expect(
        await Bun.file(
          path.join(
            fixture.paths.libraryRoot,
            build2.generationName,
            NODE_MULTICALL_BINARY,
          ),
        ).exists(),
      ).toBe(false);
      expect(await readdir(fixture.remoteTmpRoot)).toEqual([]);

      // Manual hold is preserved across SSH deliver and SSH restore.
      await holdNodeSurface({
        stateRoot: fixture.paths.stateRoot,
        reason: 'manual ssh maintenance',
        version: '0.297.0',
      });
      await deliverDevBuildViaSsh({
        host: 'fixture-host',
        build: build1,
        confirm: true,
        allowProduction: false,
        ...transport,
      });
      const restoredWithManualHold = await restoreDevBuildViaSsh({
        host: 'fixture-host',
        confirm: true,
        ...transport,
      });
      expect(restoredWithManualHold.status).toBe('restored');
      expect((await readNodeSurfaceHold(fixture.paths.stateRoot))?.reason).toBe(
        'manual ssh maintenance',
      );
    } finally {
      await fixture.release();
    }
  });

  test('interoperates across --local and --ssh in both directions without false binary mismatch', async () => {
    const workRoot = await tempRoot('dev-delivery-interop-');
    const fixture = await createLocalSshNodeFixture(workRoot);
    const build = await packFixtureDevTarball(workRoot, '0.297.0', 'interop');
    const transport = fixture.transport;

    try {
      // Direction 1: deliver via --local, restore via --ssh.
      const localDelivered = await deliverDevBuildLocally({
        build,
        confirm: true,
        platform: process.platform,
        targetRoot: fixture.targetRoot,
        homeDirectory: fixture.homeDirectory,
      });
      expect(localDelivered.status).toBe('delivered');
      const sshRestored = await restoreDevBuildViaSsh({
        host: 'fixture-host',
        confirm: true,
        ...transport,
      });
      expect(sshRestored.status).toBe('restored');
      expect(await readNodeDevBuild(fixture.paths.stateRoot)).toBeNull();
      expect(await isDevGenerationActive(fixture.paths.libraryRoot)).toBe(false);

      // Direction 2: deliver via --ssh, restore via --local.
      const sshDelivered = await deliverDevBuildViaSsh({
        host: 'fixture-host',
        build,
        confirm: true,
        allowProduction: false,
        ...transport,
      });
      expect(sshDelivered.status).toBe('delivered');
      const localRestored = await restoreLocalDevBuild({
        confirm: true,
        platform: process.platform,
        targetRoot: fixture.targetRoot,
        homeDirectory: fixture.homeDirectory,
        runUpdate: fixture.runSignedRestoreUpdate,
      });
      expect(localRestored.status).toBe('restored');
      expect(localRestored.removedDevGenerations).toEqual([build.generationName]);
      expect(await readNodeDevBuild(fixture.paths.stateRoot)).toBeNull();
      expect(await isDevGenerationActive(fixture.paths.libraryRoot)).toBe(false);
    } finally {
      await fixture.release();
    }
  });

  test('refuses a corrupt dev-build.json across both --local and --ssh deliver and restore', async () => {
    const workRoot = await tempRoot('dev-delivery-corrupt-');
    const fixture = await createLocalSshNodeFixture(workRoot);
    const build = await packFixtureDevTarball(workRoot, '0.297.0', 'corrupt');
    const transport = fixture.transport;
    const devFilePath = path.join(fixture.paths.stateRoot, NODE_DEV_BUILD_FILE);

    try {
      for (const payload of ['{not-valid-json', JSON.stringify({ schema: 'wrong' })]) {
        await writeFile(devFilePath, payload, 'utf8');
        await expect(
          deliverDevBuildLocally({
            build,
            confirm: true,
            platform: process.platform,
            targetRoot: fixture.targetRoot,
            homeDirectory: fixture.homeDirectory,
          }),
        ).rejects.toThrow('node-dev-build-invalid');
        await expect(
          restoreLocalDevBuild({
            confirm: true,
            platform: process.platform,
            targetRoot: fixture.targetRoot,
            homeDirectory: fixture.homeDirectory,
          }),
        ).rejects.toThrow('node-dev-build-invalid');
        await expect(
          deliverDevBuildViaSsh({
            host: 'fixture-host',
            build,
            confirm: true,
            allowProduction: false,
            ...transport,
          }),
        ).rejects.toThrow('node-dev-build-invalid');
        await expect(
          restoreDevBuildViaSsh({
            host: 'fixture-host',
            confirm: true,
            ...transport,
          }),
        ).rejects.toThrow('node-dev-build-invalid');
      }

      // Positive control: once the corrupt file is removed, SSH delivery succeeds normally.
      await rm(devFilePath);
      const delivered = await deliverDevBuildViaSsh({
        host: 'fixture-host',
        build,
        confirm: true,
        allowProduction: false,
        ...transport,
      });
      expect(delivered.status).toBe('delivered');
    } finally {
      await fixture.release();
    }
  });

  test('executes SSH dry-run guards against the host without copying the tarball or mutating node state', async () => {
    const workRoot = await tempRoot('dev-delivery-ssh-dryrun-');
    const fixture = await createLocalSshNodeFixture(workRoot);
    const transport = fixture.transport;
    const buildHash = 'd'.repeat(64);
    const dryRunBuild = {
      version: '0.297.0',
      buildHash,
      generationName: formatDevGenerationName('0.297.0', buildHash),
      tarballName: 'stitchdevkit-0.297.0.tgz',
      tarballPath: path.join(workRoot, 'must-not-be-copied.tgz'),
      suiteRoot: workRoot,
      release: async () => {},
    };
    const libraryBefore = (await readdir(fixture.paths.libraryRoot)).sort();

    try {
      // Positive control: an outer fleet node succeeds in dry-run without writing node state.
      await writeNodeZone(fixture.targetRoot, 'outer\n');
      const outerDryRun = await deliverDevBuildViaSsh({
        host: 'fixture-host',
        build: dryRunBuild,
        confirm: false,
        allowProduction: false,
        ...transport,
      });
      expect(outerDryRun).toEqual({
        host: 'fixture-host',
        status: 'dry-run',
        buildHash,
        generationName: dryRunBuild.generationName,
        previousReleaseVersion: '0.297.0',
      });
      expect(await readdir(fixture.remoteTmpRoot)).toEqual([]);

      // Negative control: a machine without a zone refuses in dry-run.
      await writeNodeZone(fixture.targetRoot, null);
      await expect(
        deliverDevBuildViaSsh({
          host: 'fixture-host',
          build: dryRunBuild,
          confirm: false,
          allowProduction: true,
          ...transport,
        }),
      ).rejects.toThrow('node-zone-missing');
      expect(await readdir(fixture.remoteTmpRoot)).toEqual([]);
      await writeNodeZone(fixture.targetRoot, 'inner\n');

      // Negative control: production profile without --allow-production refuses in dry-run.
      await fixture.writeProfile('production', 'owned-prod');
      await expect(
        deliverDevBuildViaSsh({
          host: 'fixture-host',
          build: dryRunBuild,
          confirm: false,
          allowProduction: false,
          ...transport,
        }),
      ).rejects.toThrow('dev-delivery-production-refused');
      expect(await readdir(fixture.remoteTmpRoot)).toEqual([]);

      // Positive control: owned node answers dry-run without copying the tarball or writing node state.
      await fixture.writeProfile('development', 'owned-dev');
      const dryRunResult = await deliverDevBuildViaSsh({
        host: 'fixture-host',
        build: dryRunBuild,
        confirm: false,
        allowProduction: false,
        ...transport,
      });
      expect(dryRunResult).toEqual({
        host: 'fixture-host',
        status: 'dry-run',
        buildHash,
        generationName: dryRunBuild.generationName,
        previousReleaseVersion: '0.297.0',
      });
      expect(await readNodeDevBuild(fixture.paths.stateRoot)).toBeNull();
      expect(await readNodeSurfaceHold(fixture.paths.stateRoot)).toBeNull();
      expect(await isDevGenerationActive(fixture.paths.libraryRoot)).toBe(false);
      expect((await readdir(fixture.paths.libraryRoot)).sort()).toEqual(libraryBefore);
      expect(await readdir(fixture.remoteTmpRoot)).toEqual([]);

      // Restore dry-run: already-release on clean node, refuses corrupt dev-build.json, dry-run on active dev build.
      const restoreClean = await restoreDevBuildViaSsh({
        host: 'fixture-host',
        confirm: false,
        ...transport,
      });
      expect(restoreClean).toEqual({
        host: 'fixture-host',
        status: 'already-release',
        restoredVersion: '0.297.0',
      });
      expect(await readdir(fixture.remoteTmpRoot)).toEqual([]);

      const devFilePath = path.join(fixture.paths.stateRoot, NODE_DEV_BUILD_FILE);
      await writeFile(devFilePath, '{corrupt', 'utf8');
      await expect(
        restoreDevBuildViaSsh({
          host: 'fixture-host',
          confirm: false,
          ...transport,
        }),
      ).rejects.toThrow('node-dev-build-invalid');
      expect(await readdir(fixture.remoteTmpRoot)).toEqual([]);
      await rm(devFilePath);

      const realBuild = await packFixtureDevTarball(workRoot, '0.297.0', 'dry-restore');
      await deliverDevBuildLocally({
        build: realBuild,
        confirm: true,
        platform: process.platform,
        targetRoot: fixture.targetRoot,
        homeDirectory: fixture.homeDirectory,
      });
      const restoreDryRun = await restoreDevBuildViaSsh({
        host: 'fixture-host',
        confirm: false,
        ...transport,
      });
      expect(restoreDryRun).toEqual({
        host: 'fixture-host',
        status: 'dry-run',
        restoredVersion: '0.297.0',
      });
      expect(await readNodeDevBuild(fixture.paths.stateRoot)).not.toBeNull();
      expect(await isDevGenerationActive(fixture.paths.libraryRoot)).toBe(true);
      expect(await readdir(fixture.remoteTmpRoot)).toEqual([]);
    } finally {
      await fixture.release();
    }
  });

  test('probes and transfers a declared traffic switch over SSH only when declared, and refuses incomplete script flags', async () => {
    const workRoot = await tempRoot('dev-delivery-ssh-switch-');
    const fixture = await createLocalSshNodeFixture(workRoot);
    const build = await packFixtureDevTarball(workRoot, '0.297.0', 'switch-ssh');
    const layout = trafficSwitchNodeLayout({ targetRoot: fixture.targetRoot });
    const switchBytes = 'staged-switch-elf-stand-in';
    const switchSha = sha256Hex(switchBytes);
    const resolved: string[] = [];

    expect(() =>
      buildSshDeliverScript({
        remoteDir: '/tmp/stitchdevkit-devbuild-abc123',
        tarballName: build.tarballName,
        version: build.version,
        buildHash: build.buildHash,
        generationName: build.generationName,
        allowProduction: false,
        trafficSwitchAssetName: trafficSwitchAssetName(build.version, 'amd64'),
      }),
    ).toThrow('dev-delivery-ssh-traffic-switch-incomplete');

    try {
      const resolveTrafficSwitch = async (arch: 'amd64' | 'arm64') => {
        resolved.push(arch);
        const assetPath = path.join(
          workRoot,
          trafficSwitchAssetName(build.version, arch),
        );
        await writeFile(assetPath, switchBytes, 'utf8');
        return { path: assetPath, sha256: switchSha, version: build.version };
      };

      /* Negative control: no traffic-switch.json on remote means no resolve and no transfer. */
      const withoutSwitch = await deliverDevBuildViaSsh({
        host: 'fixture-host',
        build,
        confirm: true,
        allowProduction: false,
        resolveTrafficSwitch,
        ...fixture.transport,
      });
      expect(withoutSwitch.status).toBe('delivered');
      expect(resolved).toEqual([]);
      expect(withoutSwitch.trafficSwitchVersion).toBeUndefined();
      const seenFile = path.join(
        fixture.paths.libraryRoot,
        build.generationName,
        'traffic-switch-seen.json',
      );
      expect(await Bun.file(seenFile).exists()).toBe(false);

      /* Positive control: declaring traffic-switch.json transfers the asset on Linux. */
      if (process.platform === 'linux') {
        await mkdir(path.dirname(layout.policyFile), { recursive: true });
        await writeFile(
          layout.policyFile,
          JSON.stringify({
            schema: TRAFFIC_SWITCH_POLICY_SCHEMA,
            listen: '127.0.0.1:8080',
          }),
        );
        const withSwitch = await deliverDevBuildViaSsh({
          host: 'fixture-host',
          build,
          confirm: true,
          allowProduction: false,
          resolveTrafficSwitch,
          ...fixture.transport,
        });
        expect(withSwitch.status).toBe('delivered');
        expect(withSwitch.trafficSwitchVersion).toBe(build.version);
        expect(withSwitch.trafficSwitchSha256).toBe(switchSha);
        expect(resolved).toHaveLength(1);
        const seen = JSON.parse(await readFile(seenFile, 'utf8'));
        expect(seen).toEqual({
          assetName: trafficSwitchAssetName(
            build.version,
            resolved[0] === 'arm64' ? 'arm64' : 'amd64',
          ),
          sha256: switchSha,
          actualSha256: switchSha,
        });
        expect(await readdir(fixture.remoteTmpRoot)).toEqual([]);
      }
    } finally {
      await fixture.release();
    }
  });
});
