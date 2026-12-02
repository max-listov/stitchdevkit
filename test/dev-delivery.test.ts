import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { NODE_MULTICALL_BINARY } from '../packages/sdk/release/src/host-apps/install.ts';
import { parseHostAppsInstallOptions } from '../packages/sdk/release/src/host-apps/install-cli.ts';
import { hostAppsPlatformPaths } from '../packages/sdk/release/src/host-apps/paths.ts';
import { readInstalledAppsVersion } from '../packages/sdk/release/src/node/commands/export-inventory.ts';
import { configureNodeUpdateSource } from '../packages/sdk/release/src/node/update/configuration.ts';
import type { NodeUpdateProof } from '../packages/sdk/release/src/node/update/contract.ts';
import {
  CLIENT_NODE_MARKER_FILE,
  formatDevGenerationName,
  isDevGenerationActive,
  parseNodeGenerationName,
  readNodeDevBuild,
} from '../packages/sdk/release/src/node/update/dev-build.ts';
import {
  holdNodeSurface,
  readNodeSurfaceHold,
} from '../packages/sdk/release/src/node/update/hold.ts';
import { readPreviousGenerationWriters } from '../packages/sdk/release/src/node/update/previous-writers.ts';
import { readNodeUpdateStatus } from '../packages/sdk/release/src/node/update/status.ts';
import { runNodeUpdate } from '../packages/sdk/release/src/node/update/update.ts';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import { runFiniteCommand } from '../packages/sdk/src/index.ts';
import {
  deliverDevBuildToConsumer,
  restoreConsumerDevBuild,
} from '../scripts/dev-delivery/consumer.ts';
import {
  deliverDevBuildLocally,
  restoreLocalDevBuild,
} from '../scripts/dev-delivery/local-node.ts';
import {
  assertOwnedDevDeliveryTarget,
  assertSafeSshHost,
  type PackedDevBuild,
} from '../scripts/dev-delivery/pack.ts';
import {
  buildSshDeliverScript,
  buildSshRestoreScript,
} from '../scripts/dev-delivery/ssh-scripts.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

function makeFakeBuild(workRoot: string, label: string): PackedDevBuild {
  const buildHash = sha256Hex(`dev-build-${label}`);
  const version = '0.297.0';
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

describe('fast reversible dev delivery', () => {
  test('parses both signed and dev generation directory names while returning clean semver', () => {
    expect(parseNodeGenerationName('0.297.0')).toEqual({
      version: '0.297.0',
      devHash: null,
    });
    expect(parseNodeGenerationName('0.297.0-dev.0123456789ab')).toEqual({
      version: '0.297.0',
      devHash: '0123456789ab',
    });
    expect(parseNodeGenerationName('not-a-version')).toBeNull();
  });

  test('refuses client-node markers unconditionally and refuses production without --allow-production', async () => {
    const targetRoot = await tempRoot('dev-delivery-guards-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await mkdir(paths.stateRoot, { recursive: true });
    await writeFile(
      paths.profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'owned-prod',
        environment: 'production',
        stateRoot: paths.stateRoot,
      }),
    );

    await expect(
      assertOwnedDevDeliveryTarget({
        targetRoot,
        stateRoot: paths.stateRoot,
        profileFile: paths.profileFile,
        allowProduction: false,
      }),
    ).rejects.toThrow('dev-delivery-production-refused');

    await expect(
      assertOwnedDevDeliveryTarget({
        targetRoot,
        stateRoot: paths.stateRoot,
        profileFile: paths.profileFile,
        allowProduction: true,
      }),
    ).resolves.toEqual({ environment: 'production' });

    await writeFile(
      path.join(targetRoot, 'etc/stitchdevkit', CLIENT_NODE_MARKER_FILE),
      'client\n',
    );
    await expect(
      assertOwnedDevDeliveryTarget({
        targetRoot,
        stateRoot: paths.stateRoot,
        profileFile: paths.profileFile,
        allowProduction: true,
      }),
    ).rejects.toThrow('dev-delivery-client-node-refused');

    // Separate negative control: <stateRoot>/client-node marker also refuses unconditionally.
    await rm(path.join(targetRoot, 'etc/stitchdevkit', CLIENT_NODE_MARKER_FILE));
    await writeFile(path.join(paths.stateRoot, CLIENT_NODE_MARKER_FILE), 'client\n');
    await expect(
      assertOwnedDevDeliveryTarget({
        targetRoot,
        stateRoot: paths.stateRoot,
        profileFile: paths.profileFile,
        allowProduction: true,
      }),
    ).rejects.toThrow('dev-delivery-client-node-refused');
  });

  test('delivers repeated same-version dev builds into dedicated -dev.<hash> slots, preserves manual holds, reports devBuild in devkit status, and cleanly restores', async () => {
    const workRoot = await tempRoot('dev-delivery-cycle-');
    const targetRoot = path.join(workRoot, 'node');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await mkdir(paths.stateRoot, { recursive: true });
    await mkdir(path.join(paths.libraryRoot, '0.297.0'), { recursive: true });

    const signedBinary = path.join(paths.libraryRoot, '0.297.0', NODE_MULTICALL_BINARY);
    await writeFile(signedBinary, 'signed-0.297.0-bytes');
    await symlink(
      path.join(paths.libraryRoot, '0.297.0'),
      path.join(paths.libraryRoot, 'current'),
    );
    await writeFile(
      paths.profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'owned-dev',
        environment: 'development',
        stateRoot: paths.stateRoot,
      }),
    );

    const build1 = makeFakeBuild(workRoot, 'one');
    const build2 = makeFakeBuild(workRoot, 'two');

    // Dry-run without --confirm writes nothing.
    const dryRun = await deliverDevBuildLocally({
      build: build1,
      confirm: false,
      platform: 'linux',
      targetRoot,
    });
    expect(dryRun.status).toBe('dry-run');
    expect(await readNodeDevBuild(paths.stateRoot)).toBeNull();

    const appliedSlots: string[] = [];
    const fakeApply = async (applyInput: { version: string; devBuildHash?: string }) => {
      const slot = applyInput.devBuildHash
        ? formatDevGenerationName(applyInput.version, applyInput.devBuildHash)
        : applyInput.version;
      appliedSlots.push(slot);
      const slotDir = path.join(paths.libraryRoot, slot);
      await mkdir(slotDir, { recursive: true });
      await writeFile(path.join(slotDir, NODE_MULTICALL_BINARY), `bytes-${slot}`);
      const currentLink = path.join(paths.libraryRoot, 'current');
      const tmpLink = `${currentLink}.tmp`;
      await symlink(slotDir, tmpLink);
      await rename(tmpLink, currentLink);
      return { ok: true, detail: `installed ${slot}` };
    };

    const delivered1 = await deliverDevBuildLocally({
      build: build1,
      confirm: true,
      platform: 'linux',
      targetRoot,
      apply: fakeApply,
    });
    expect(delivered1.status).toBe('delivered');
    expect(delivered1.holdCreatedByDevDelivery).toBe(true);
    expect(await isDevGenerationActive(paths.libraryRoot)).toBe(true);
    expect(await readInstalledAppsVersion(paths.libraryRoot)).toBe('0.297.0');
    // Signed 0.297.0 generation remains untouched on disk.
    expect(await readFile(signedBinary, 'utf8')).toBe('signed-0.297.0-bytes');

    // Second dev delivery of the SAME 0.297.0 version compiles a distinct slot and cleans up the old dev slot.
    const delivered2 = await deliverDevBuildLocally({
      build: build2,
      confirm: true,
      platform: 'linux',
      targetRoot,
      apply: fakeApply,
    });
    expect(delivered2.generationName).not.toBe(delivered1.generationName);
    expect(appliedSlots).toEqual([build1.generationName, build2.generationName]);
    expect(
      await Bun.file(
        path.join(paths.libraryRoot, build1.generationName, NODE_MULTICALL_BINARY),
      ).exists(),
    ).toBe(false);

    const statusDuringDev = await readNodeUpdateStatus({
      platform: 'linux',
      targetRoot,
      verify: async () => ({
        version: '0.297.0',
        planeVersion: '0.297.0',
        resident: 'not-declared',
        inventory: { outcome: 'ok', errors: 0 },
      }),
    });
    expect(statusDuringDev.devBuild?.buildHash).toBe(build2.buildHash);
    expect(statusDuringDev.devBuild?.previousReleaseVersion).toBe('0.297.0');
    expect(statusDuringDev.hold?.reason).toContain('dev-build');

    // Restore switches back to signed release, releases dev-created hold, clears dev-build.json and *-dev.*.
    const restored = await restoreLocalDevBuild({
      confirm: true,
      platform: 'linux',
      targetRoot,
      runUpdate: async () => {
        await fakeApply({ version: '0.297.0' });
        return {
          schema: 'node-update/v1',
          operationId: crypto.randomUUID(),
          status: 'updated',
          mode: 'apply',
          fromVersion: '0.297.0',
          target: null,
          available: null,
          observedVersion: '0.297.0',
          selfVerification: 'verified',
          proof: null,
          detail: 'restored signed 0.297.0',
          stage: 'self-verification',
          checkedAt: new Date().toISOString(),
          elapsedMs: 1,
          transferredBytes: 0,
        };
      },
    });
    expect(restored.status).toBe('restored');
    expect(restored.restoredVersion).toBe('0.297.0');
    expect(restored.releasedHold).toBe(true);
    expect(restored.removedDevGenerations).toEqual([build2.generationName]);
    expect(await readNodeSurfaceHold(paths.stateRoot)).toBeNull();
    expect(await readNodeDevBuild(paths.stateRoot)).toBeNull();
    expect(await isDevGenerationActive(paths.libraryRoot)).toBe(false);

    // Pre-existing manual hold is NOT cleared by dev:restore.
    await holdNodeSurface({
      stateRoot: paths.stateRoot,
      reason: 'manual operator maintenance',
      version: '0.297.0',
    });
    const deliveredWithManualHold = await deliverDevBuildLocally({
      build: build1,
      confirm: true,
      platform: 'linux',
      targetRoot,
      apply: fakeApply,
    });
    expect(deliveredWithManualHold.holdCreatedByDevDelivery).toBe(false);
    const restoredWithManualHold = await restoreLocalDevBuild({
      confirm: true,
      platform: 'linux',
      targetRoot,
      runUpdate: async () => {
        await fakeApply({ version: '0.297.0' });
        return {
          schema: 'node-update/v1',
          operationId: crypto.randomUUID(),
          status: 'updated',
          mode: 'apply',
          fromVersion: '0.297.0',
          target: null,
          available: null,
          observedVersion: '0.297.0',
          selfVerification: 'verified',
          proof: null,
          detail: 'restored',
          stage: 'self-verification',
          checkedAt: new Date().toISOString(),
          elapsedMs: 1,
          transferredBytes: 0,
        };
      },
    });
    expect(restoredWithManualHold.releasedHold).toBe(false);
    expect((await readNodeSurfaceHold(paths.stateRoot))?.reason).toBe(
      'manual operator maintenance',
    );
  });

  test('delivers and cleanly restores a consumer SDK tarball backup', async () => {
    const workRoot = await tempRoot('dev-delivery-consumer-');
    const consumerRoot = path.join(workRoot, 'consumer');
    const pkgSrc = path.join(workRoot, 'fake-pkg');
    await mkdir(consumerRoot, { recursive: true });
    await mkdir(pkgSrc, { recursive: true });
    await writeFile(
      path.join(pkgSrc, 'package.json'),
      JSON.stringify({ name: 'stitchdevkit', version: '0.297.0', main: './index.js' }),
    );
    await writeFile(path.join(pkgSrc, 'index.js'), 'export const dev = true;\n');

    const packed = await runFiniteCommand({
      argv: ['bun', 'pm', 'pack', '--destination', workRoot, '--quiet'],
      cwd: pkgSrc,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 * 1024 } },
      timeoutMs: 60_000,
    });
    expect(packed.exitCode).toBe(0);

    const originalPkg = `${JSON.stringify({ name: 'example-consumer', private: true }, null, 2)}\n`;
    await writeFile(path.join(consumerRoot, 'package.json'), originalPkg, 'utf8');

    const build = makeFakeBuild(workRoot, 'consumer');
    const dryRun = await deliverDevBuildToConsumer({
      consumerRoot,
      build,
      confirm: false,
    });
    expect(dryRun.status).toBe('dry-run');

    const delivered = await deliverDevBuildToConsumer({
      consumerRoot,
      build,
      confirm: true,
    });
    expect(delivered.status).toBe('delivered');
    expect(await readFile(path.join(consumerRoot, 'package.json'), 'utf8')).toContain(
      '.devkit/dev-tarballs/',
    );

    const restored = await restoreConsumerDevBuild({ consumerRoot, confirm: true });
    expect(restored.status).toBe('restored');
    expect(await readFile(path.join(consumerRoot, 'package.json'), 'utf8')).toBe(
      originalPkg,
    );
    expect(
      await Bun.file(
        path.join(consumerRoot, '.devkit/dev-delivery-restore.json'),
      ).exists(),
    ).toBe(false);
  });

  test('real runNodeUpdate forces signed reinstall over same-version dev build, preserves manual holds on restore, refuses binary mismatch, and validates SSH scripts and CLI options', async () => {
    // 1. install-cli --dev-build-hash option parsing & previous-writers dev generation recognition.
    const validHash = 'a'.repeat(64);
    expect(
      parseHostAppsInstallOptions(['--dev-build-hash', validHash]).devBuildHash,
    ).toBe(validHash);
    const prevWriters = await readPreviousGenerationWriters({
      libraryRoot: '/usr/local/lib/stitchdevkit/apps',
      targetVersion: '0.297.0',
      processTable: async () => [
        {
          pid: 4242,
          ppid: 1,
          executable: `/usr/local/lib/stitchdevkit/apps/0.297.0-dev.${validHash.slice(0, 12)}/apps`,
          argv: [],
          commandLine: null,
          residentService: false,
        },
      ],
    });
    expect(prevWriters.map((writer) => writer.pid)).toEqual([4242]);

    // 2. SSH host validation and POSIX syntax verification of deliver/restore scripts.
    expect(() => assertSafeSshHost('-oProxyCommand=id')).toThrow(
      'dev-delivery-invalid-ssh-host',
    );
    expect(assertSafeSshHost('owned-host-01.local')).toBe('owned-host-01.local');
    const deliverScript = buildSshDeliverScript({
      remoteDir: '/tmp/stitchdevkit-devbuild-123456',
      tarballName: 'stitchdevkit-0.297.0.tgz',
      version: '0.297.0',
      buildHash: validHash,
      generationName: formatDevGenerationName('0.297.0', validHash),
      allowProduction: false,
    });
    const restoreScript = buildSshRestoreScript();
    for (const script of [deliverScript, restoreScript]) {
      const shCheck = await runFiniteCommand({
        argv: ['/bin/sh', '-n'],
        cwd: process.cwd(),
        stdin: new TextEncoder().encode(script),
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 65_536 } },
        timeoutMs: 10_000,
      });
      expect(shCheck.exitCode).toBe(0);
      expect(script.endsWith('\ndevkit status --json')).toBe(true);
    }

    // 3. Real runNodeUpdate against signed GitHub Releases fixture with active dev build + manual hold.
    const workRoot = await tempRoot('dev-delivery-real-update-');
    const targetRoot = path.join(workRoot, 'target');
    const homeDirectory = path.join(workRoot, 'home');
    const paths = hostAppsPlatformPaths({
      platform: 'linux',
      targetRoot,
      homeDirectory,
    });
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await mkdir(paths.stateRoot, { recursive: true });
    await mkdir(homeDirectory, { recursive: true });
    await mkdir(path.join(paths.libraryRoot, '0.297.0'), { recursive: true });
    const signedBinary = path.join(paths.libraryRoot, '0.297.0', NODE_MULTICALL_BINARY);
    await writeFile(signedBinary, 'signed-0.297.0-bytes');
    await symlink('0.297.0', path.join(paths.libraryRoot, 'current'));

    const keyPair = generateKeyPairSync('ed25519');
    const publicKeyPem = String(
      keyPair.publicKey.export({ type: 'spki', format: 'pem' }),
    );
    const privateKeyPem = String(
      keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    );
    const keyFile = path.join(workRoot, 'release-public.pem');
    await writeFile(keyFile, publicKeyPem, 'utf8');
    const archiveBytes = new Uint8Array(Buffer.from('signed-0.297.0-tarball'));
    const archiveName = 'stitchdevkit-0.297.0.tgz';
    const sumsText = `${sha256Hex(archiveBytes)}  ${archiveName}\n`;
    const sumsSig = new Uint8Array(
      sign(null, Buffer.from(sumsText, 'utf8'), privateKeyPem),
    );
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req): Response {
        const url = new URL(req.url);
        if (url.pathname === '/repos/example/devkit/releases/latest') {
          return Response.json({
            tag_name: 'v0.297.0',
            assets: [
              {
                name: 'SHA256SUMS',
                browser_download_url: `${url.origin}/SHA256SUMS`,
                size: sumsText.length,
              },
              {
                name: 'SHA256SUMS.sig',
                browser_download_url: `${url.origin}/SHA256SUMS.sig`,
                size: sumsSig.byteLength,
              },
              {
                name: archiveName,
                browser_download_url: `${url.origin}/${archiveName}`,
                size: archiveBytes.byteLength,
              },
            ],
          });
        }
        if (url.pathname === '/SHA256SUMS') return new Response(sumsText);
        if (url.pathname === '/SHA256SUMS.sig') return new Response(Buffer.from(sumsSig));
        if (url.pathname === `/${archiveName}`)
          return new Response(Buffer.from(archiveBytes));
        return new Response('not found', { status: 404 });
      },
    });
    try {
      await writeFile(
        paths.profileFile,
        JSON.stringify({
          schema: 'host-apps-profile/v1',
          mode: 'systemd',
          nodeId: 'owned-real',
          environment: 'development',
          stateRoot: paths.stateRoot,
        }),
      );
      await configureNodeUpdateSource({
        platform: 'linux',
        targetRoot,
        homeDirectory,
        source: {
          kind: 'github-releases',
          repository: 'example/devkit',
          publicKeyFile: keyFile,
          apiBaseUrl: server.url.origin,
        },
      });
      await holdNodeSurface({
        stateRoot: paths.stateRoot,
        reason: 'manual operator maintenance',
        version: '0.297.0',
      });

      const build = makeFakeBuild(workRoot, 'real-restore');
      const applySlot = async (applyInput: {
        version: string;
        devBuildHash?: string;
      }) => {
        const slot = applyInput.devBuildHash
          ? formatDevGenerationName(applyInput.version, applyInput.devBuildHash)
          : applyInput.version;
        const slotDir = path.join(paths.libraryRoot, slot);
        await mkdir(slotDir, { recursive: true });
        if (applyInput.devBuildHash) {
          await writeFile(path.join(slotDir, NODE_MULTICALL_BINARY), `dev-${slot}`);
        }
        const currentLink = path.join(paths.libraryRoot, 'current');
        const tmpLink = `${currentLink}.tmp`;
        await symlink(slot, tmpLink);
        await rename(tmpLink, currentLink);
        return { ok: true, detail: `installed ${slot}` };
      };

      const delivered = await deliverDevBuildLocally({
        build,
        confirm: true,
        platform: 'linux',
        targetRoot,
        homeDirectory,
        apply: applySlot,
      });
      expect(delivered.holdCreatedByDevDelivery).toBe(false);
      expect(await isDevGenerationActive(paths.libraryRoot)).toBe(true);

      // Negative control: tampered signed binary is refused before restore runs.
      await writeFile(signedBinary, 'tampered-signed-bytes');
      await expect(
        restoreLocalDevBuild({
          confirm: true,
          platform: 'linux',
          targetRoot,
          homeDirectory,
          euid: 0,
        }),
      ).rejects.toThrow('dev-restore-signed-binary-mismatch');
      await writeFile(signedBinary, 'signed-0.297.0-bytes');

      // Real runNodeUpdate invoked by restoreLocalDevBuild temporarily lifts manual hold,
      // forces signed reinstall of same 0.297.0 version, and re-applies the manual hold.
      const proofFor = (version: string) => async (): Promise<NodeUpdateProof> => ({
        version,
        planeVersion: version,
        resident: 'not-declared',
        available: null,
        inventory: { outcome: 'ok', errors: 0 },
      });
      let signedApplyCalled = false;
      const restored = await restoreLocalDevBuild({
        confirm: true,
        platform: 'linux',
        targetRoot,
        homeDirectory,
        euid: 0,
        runUpdate: (opts) =>
          runNodeUpdate({
            ...opts,
            verify: proofFor('0.297.0'),
            previousWriters: { processTable: async () => [] },
            apply: async (applyInput) => {
              signedApplyCalled = true;
              return applySlot({ version: applyInput.version });
            },
          }),
      });
      expect(signedApplyCalled).toBe(true);
      expect(restored.status).toBe('restored');
      /* The signed update removed the dev slot itself; the report still names it. */
      expect(restored.removedDevGenerations).toEqual([build.generationName]);
      expect(restored.releasedHold).toBe(false);
      expect(await isDevGenerationActive(paths.libraryRoot)).toBe(false);
      expect(await readNodeDevBuild(paths.stateRoot)).toBeNull();
      expect((await readNodeSurfaceHold(paths.stateRoot))?.reason).toBe(
        'manual operator maintenance',
      );
    } finally {
      server.stop(true);
    }
  });
});
