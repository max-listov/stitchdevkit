import { describe, expect, test } from 'bun:test';
import { readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { NODE_MULTICALL_BINARY } from '../packages/sdk/release/src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../packages/sdk/release/src/host-apps/paths.ts';
import {
  CLIENT_NODE_MARKER_FILE,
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

      // Negative control: client-node marker refuses even with --allow-production.
      const markerPath = path.join(fixture.paths.stateRoot, CLIENT_NODE_MARKER_FILE);
      await writeFile(markerPath, 'client\n', 'utf8');
      await expect(
        deliverDevBuildViaSsh({
          host: 'fixture-host',
          build: build2,
          confirm: true,
          allowProduction: true,
          ...transport,
        }),
      ).rejects.toThrow('dev-delivery-client-node-refused');
      await rm(markerPath);

      // Second SSH delivery of the same version replaces the previous dev slot and preserves signed metadata.
      const delivered2 = await deliverDevBuildViaSsh({
        host: 'fixture-host',
        build: build2,
        confirm: true,
        allowProduction: false,
        ...transport,
      });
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
    const etcMarker = path.join(
      fixture.targetRoot,
      'etc/stitchdevkit',
      CLIENT_NODE_MARKER_FILE,
    );
    const stateMarker = path.join(fixture.paths.stateRoot, CLIENT_NODE_MARKER_FILE);
    const libraryBefore = (await readdir(fixture.paths.libraryRoot)).sort();

    try {
      // Negative control: /etc/stitchdevkit/client-node marker refuses even in dry-run with --allow-production.
      await writeFile(etcMarker, 'client\n', 'utf8');
      await expect(
        deliverDevBuildViaSsh({
          host: 'fixture-host',
          build: dryRunBuild,
          confirm: false,
          allowProduction: true,
          ...transport,
        }),
      ).rejects.toThrow('dev-delivery-client-node-refused');
      expect(await readdir(fixture.remoteTmpRoot)).toEqual([]);
      await rm(etcMarker);

      // Negative control: <stateRoot>/client-node marker also refuses in dry-run.
      await writeFile(stateMarker, 'client\n', 'utf8');
      await expect(
        deliverDevBuildViaSsh({
          host: 'fixture-host',
          build: dryRunBuild,
          confirm: false,
          allowProduction: true,
          ...transport,
        }),
      ).rejects.toThrow('dev-delivery-client-node-refused');
      expect(await readdir(fixture.remoteTmpRoot)).toEqual([]);
      await rm(stateMarker);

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
});
