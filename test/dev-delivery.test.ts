import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { NODE_MULTICALL_BINARY } from '../packages/sdk/release/src/host-apps/install.ts';
import { parseHostAppsInstallOptions } from '../packages/sdk/release/src/host-apps/install-cli-options.ts';
import { hostAppsPlatformPaths } from '../packages/sdk/release/src/host-apps/paths.ts';
import { readInstalledAppsVersion } from '../packages/sdk/release/src/node/commands/export-inventory.ts';
import { configureNodeUpdateSource } from '../packages/sdk/release/src/node/update/configuration.ts';
import type { NodeUpdateProof } from '../packages/sdk/release/src/node/update/contract.ts';
import {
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
import { doctorConsumer } from '../packages/sdk/src/doctor.ts';
import {
  runFiniteCommand,
  verifyInstalledConsumerRelease,
  verifySelf,
} from '../packages/sdk/src/index.ts';
import { CURRENT_PACKAGE_SUPPLY } from '../packages/sdk/src/package-supply-contract.ts';
import {
  deliverDevBuildToConsumer,
  restoreConsumerDevBuild,
} from '../scripts/dev-delivery/consumer.ts';
import {
  deliverDevkitPreviewToConsumers,
  readPreviewSource,
} from '../scripts/dev-delivery/consumer-preview.ts';
import {
  deliverDevBuildLocally,
  restoreLocalDevBuild,
} from '../scripts/dev-delivery/local-node.ts';
import {
  assertDevDeliveryTarget,
  assertSafeSshHost,
  type PackedDevBuild,
} from '../scripts/dev-delivery/pack.ts';
import {
  buildSshDeliverScript,
  buildSshRestoreScript,
} from '../scripts/dev-delivery/ssh-scripts.ts';
import { writeNodeZone } from './fixtures/node-zone.ts';
import { requireProcessSync } from './fixtures/run-process.ts';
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

  test('delivers to zone-marked fleet nodes (inner and outer): missing or invalid zone refuses, production needs --allow-production', async () => {
    const targetRoot = await tempRoot('dev-delivery-guards-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await mkdir(paths.stateRoot, { recursive: true });
    await writeFile(
      paths.profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'fleet-prod',
        environment: 'production',
        stateRoot: paths.stateRoot,
      }),
    );
    const guard = (allowProduction: boolean) =>
      assertDevDeliveryTarget({
        targetRoot,
        profileFile: paths.profileFile,
        allowProduction,
      });

    // A machine without a zone or with an invalid zone is refused.
    await expect(guard(true)).rejects.toThrow(
      `node-zone-missing: ${path.join(targetRoot, 'etc/stitch/zone')} is absent`,
    );
    await writeNodeZone(targetRoot, 'bogus\n');
    await expect(guard(true)).rejects.toThrow('node-zone-invalid');

    // Both outer and inner nodes accept delivery once --allow-production is passed on production profiles.
    await writeNodeZone(targetRoot, 'outer\n');
    await expect(guard(false)).rejects.toThrow('dev-delivery-production-refused');
    await expect(guard(true)).resolves.toEqual({
      zone: 'outer',
      environment: 'production',
    });

    await writeNodeZone(targetRoot, 'inner\n');
    await expect(guard(false)).rejects.toThrow('dev-delivery-production-refused');
    await expect(guard(true)).resolves.toEqual({
      zone: 'inner',
      environment: 'production',
    });
  });

  test('delivers repeated same-version dev builds into dedicated -dev.<hash> slots, preserves manual holds, reports devBuild in devkit status, and cleanly restores', async () => {
    const workRoot = await tempRoot('dev-delivery-cycle-');
    const targetRoot = path.join(workRoot, 'node');
    await writeNodeZone(targetRoot, 'inner\n');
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

  test('a preview judges every consumer before it writes the first', async () => {
    const workRoot = await tempRoot('dev-delivery-preview-all-or-none-');
    const pinned = path.join(workRoot, 'pinned');
    const unpinned = path.join(workRoot, 'unpinned');
    await mkdir(pinned, { recursive: true });
    await mkdir(unpinned, { recursive: true });
    const pinnedManifest = `${JSON.stringify({ name: 'pinned', private: true, devDependencies: { stitchdevkit: '0.297.0' } }, null, 2)}\n`;
    await writeFile(path.join(pinned, 'package.json'), pinnedManifest);
    await writeFile(
      path.join(unpinned, 'package.json'),
      `${JSON.stringify({ name: 'unpinned', private: true }, null, 2)}\n`,
    );
    const input = {
      build: makeFakeBuild(workRoot, 'preview'),
      source: await readPreviewSource(path.resolve(import.meta.dir, '..')),
      confirm: true,
    };
    await expect(
      deliverDevkitPreviewToConsumers({ ...input, consumerRoots: [pinned, unpinned] }),
    ).rejects.toThrow('devkit-preview-consumer-unpinned');
    expect(await readFile(path.join(pinned, 'package.json'), 'utf8')).toBe(
      pinnedManifest,
    );
    expect(
      await Bun.file(path.join(pinned, '.devkit/devkit-preview.json')).exists(),
    ).toBe(false);
  });

  test('refuses delivering into a nested consumer already managed by an ancestor dev-delivery while allowing independent nested consumers', async () => {
    const workRoot = await tempRoot('dev-delivery-nested-guard-');
    const packTarball = async (version: string) => {
      const srcDir = path.join(workRoot, `fake-pkg-${version}`);
      const outDir = path.join(workRoot, `packed-${version}`);
      await mkdir(srcDir, { recursive: true });
      await mkdir(outDir, { recursive: true });
      await writeFile(
        path.join(srcDir, 'package.json'),
        JSON.stringify({ name: 'stitchdevkit', version, main: './index.js' }),
      );
      await writeFile(path.join(srcDir, 'index.js'), 'export const dev = true;\n');
      const packed = await runFiniteCommand({
        argv: ['bun', 'pm', 'pack', '--destination', outDir, '--quiet'],
        cwd: srcDir,
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 1024 * 1024 } },
        timeoutMs: 60_000,
      });
      expect(packed.exitCode).toBe(0);
      const tarballPath = path.join(outDir, `stitchdevkit-${version}.tgz`);
      return { tarballPath, bytes: await readFile(tarballPath) };
    };

    const released = await packTarball('0.296.0');
    const devPkg = await packTarball('0.297.0');
    const releasedIntegrity = `sha512-${createHash('sha512').update(released.bytes).digest('base64')}`;
    const releasedShasum = createHash('sha1').update(released.bytes).digest('hex');

    const registry = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req): Response {
        const url = new URL(req.url);
        if (url.pathname === '/stitchdevkit') {
          return Response.json({
            name: 'stitchdevkit',
            'dist-tags': { latest: '0.296.0' },
            versions: {
              '0.296.0': {
                name: 'stitchdevkit',
                version: '0.296.0',
                main: './index.js',
                dist: {
                  tarball: `${url.origin}/stitchdevkit-0.296.0.tgz`,
                  shasum: releasedShasum,
                  integrity: releasedIntegrity,
                },
              },
            },
          });
        }
        if (url.pathname === '/stitchdevkit-0.296.0.tgz') {
          return new Response(released.bytes, {
            headers: { 'content-type': 'application/octet-stream' },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      const build: PackedDevBuild = {
        ...makeFakeBuild(workRoot, 'nested-guard'),
        tarballPath: devPkg.tarballPath,
      };
      const parentRoot = path.join(workRoot, 'repo');
      const releaseDir = path.join(parentRoot, 'scripts/release');
      const backendDir = path.join(parentRoot, 'packages/backend');
      const unrelatedDir = path.join(parentRoot, 'tools/independent');
      for (const dir of [parentRoot, releaseDir, backendDir, unrelatedDir]) {
        await mkdir(dir, { recursive: true });
      }
      const bunfigText = `[install]\nregistry = "${registry.url.origin}"\ncache = { dir = "${path.join(workRoot, 'bun-cache')}" }\n`;
      for (const dir of [parentRoot, releaseDir, unrelatedDir]) {
        await writeFile(path.join(dir, 'bunfig.toml'), bunfigText);
      }

      const originalParentPkg = `${JSON.stringify(
        {
          name: 'parent-repo',
          private: true,
          workspaces: ['packages/*'],
          devDependencies: { stitchdevkit: '0.296.0' },
        },
        null,
        2,
      )}\n`;
      const originalReleasePkg = `${JSON.stringify(
        {
          name: 'parent-repo-release',
          private: true,
          dependencies: { stitchdevkit: '0.296.0' },
        },
        null,
        2,
      )}\n`;
      const originalBackendPkg = `${JSON.stringify(
        {
          name: '@parent/backend',
          private: true,
          dependencies: { stitchdevkit: '0.296.0' },
        },
        null,
        2,
      )}\n`;
      const originalUnrelatedPkg = `${JSON.stringify(
        { name: 'independent-tool', private: true },
        null,
        2,
      )}\n`;
      await writeFile(path.join(parentRoot, 'package.json'), originalParentPkg);
      await writeFile(path.join(releaseDir, 'package.json'), originalReleasePkg);
      await writeFile(path.join(backendDir, 'package.json'), originalBackendPkg);
      await writeFile(path.join(unrelatedDir, 'package.json'), originalUnrelatedPkg);

      /* Negative control 1: when parent is NOT delivered, delivering directly to a nested consumer works and restores cleanly. */
      const nestedFirst = await deliverDevBuildToConsumer({
        consumerRoot: releaseDir,
        build,
        confirm: true,
      });
      expect(nestedFirst.status).toBe('delivered');
      const nestedRestored = await restoreConsumerDevBuild({
        consumerRoot: releaseDir,
        confirm: true,
      });
      expect(nestedRestored.status).toBe('restored');
      expect(await readFile(path.join(releaseDir, 'package.json'), 'utf8')).toBe(
        originalReleasePkg,
      );

      /* Deliver parent checkout (manages scripts/release and packages/backend via extraPackageJsons/extraBunLocks). */
      const parentDelivered = await deliverDevBuildToConsumer({
        consumerRoot: parentRoot,
        build,
        confirm: true,
      });
      expect(parentDelivered.status).toBe('delivered');
      const managedReleasePkgAfterParent = await readFile(
        path.join(releaseDir, 'package.json'),
        'utf8',
      );
      expect(managedReleasePkgAfterParent).toContain('../../.devkit/dev-tarballs/');

      /* Positive control: delivering into managed nested boundaries (confirm, dry-run, workspace, or symlink) fails closed. */
      await expect(
        deliverDevBuildToConsumer({ consumerRoot: releaseDir, build, confirm: true }),
      ).rejects.toThrow('dev-delivery-nested-consumer-already-managed');
      await expect(
        deliverDevBuildToConsumer({ consumerRoot: releaseDir, build, confirm: false }),
      ).rejects.toThrow('dev-delivery-nested-consumer-already-managed');
      await expect(
        deliverDevBuildToConsumer({ consumerRoot: backendDir, build, confirm: true }),
      ).rejects.toThrow('dev-delivery-nested-consumer-already-managed');

      const releaseLink = path.join(workRoot, 'release-link');
      await symlink(releaseDir, releaseLink);
      await expect(
        deliverDevBuildToConsumer({ consumerRoot: releaseLink, build, confirm: true }),
      ).rejects.toThrow('dev-delivery-nested-consumer-already-managed');

      /* Verify no nested backup or tarball was written and the parent-managed manifest was untouched. */
      expect(
        await Bun.file(
          path.join(releaseDir, '.devkit/dev-delivery-restore.json'),
        ).exists(),
      ).toBe(false);
      expect(await readFile(path.join(releaseDir, 'package.json'), 'utf8')).toBe(
        managedReleasePkgAfterParent,
      );

      /* Negative control 2: an unrelated nested directory not covered by parent backup still delivers independently. */
      const independent = await deliverDevBuildToConsumer({
        consumerRoot: unrelatedDir,
        build,
        confirm: true,
      });
      expect(independent.status).toBe('delivered');
      expect(
        (await restoreConsumerDevBuild({ consumerRoot: unrelatedDir, confirm: true }))
          .status,
      ).toBe('restored');
      expect(await readFile(path.join(unrelatedDir, 'package.json'), 'utf8')).toBe(
        originalUnrelatedPkg,
      );

      /* Parent restore still succeeds cleanly. */
      const parentRestored = await restoreConsumerDevBuild({
        consumerRoot: parentRoot,
        confirm: true,
      });
      expect(parentRestored.status).toBe('restored');
      expect(await readFile(path.join(releaseDir, 'package.json'), 'utf8')).toBe(
        originalReleasePkg,
      );
    } finally {
      registry.stop(true);
    }
  }, 120_000);

  test('aligns workspace and standalone manifests on consumer dev delivery, supports re-delivery, passes doctor and verify, and restores byte-for-byte', async () => {
    const workRoot = await tempRoot('dev-delivery-ws-consumer-');
    const packFakeSdk = async (version: string, marker: string) => {
      const srcDir = path.join(workRoot, `sdk-${version}-${marker}`);
      await mkdir(path.join(srcDir, 'lib'), { recursive: true });
      await writeFile(
        path.join(srcDir, 'package.json'),
        `${JSON.stringify(
          {
            name: 'stitchdevkit',
            version,
            type: 'module',
            exports: { '.': './index.js' },
            devkitSupply: CURRENT_PACKAGE_SUPPLY,
            entrypoints: { update: './lib/entrypoints/update.js' },
          },
          null,
          2,
        )}\n`,
      );
      await writeFile(
        path.join(srcDir, 'index.js'),
        `export const marker = ${JSON.stringify(marker)};\n`,
      );
      await writeFile(
        path.join(srcDir, 'lib/package-imports.json'),
        `${JSON.stringify({ schema: 'devkit-package-imports/v1', imports: {} }, null, 2)}\n`,
      );
      const outDir = path.join(workRoot, `packed-${version}-${marker}`);
      await mkdir(outDir, { recursive: true });
      const packed = await runFiniteCommand({
        argv: ['bun', 'pm', 'pack', '--destination', outDir, '--quiet'],
        cwd: srcDir,
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 1024 * 1024 } },
        timeoutMs: 60_000,
      });
      expect(packed.exitCode).toBe(0);
      const tarballPath = path.join(outDir, `stitchdevkit-${version}.tgz`);
      return { tarballPath, bytes: await readFile(tarballPath) };
    };

    const released = await packFakeSdk('0.309.1', 'released');
    const devOne = await packFakeSdk('0.310.0', 'dev-1');
    const devTwo = await packFakeSdk('0.310.0', 'dev-2');
    const releasedIntegrity = `sha512-${createHash('sha512').update(released.bytes).digest('base64')}`;
    const releasedShasum = createHash('sha1').update(released.bytes).digest('hex');

    const registry = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req): Response {
        const url = new URL(req.url);
        if (url.pathname === '/stitchdevkit') {
          return Response.json({
            name: 'stitchdevkit',
            'dist-tags': { latest: '0.309.1' },
            versions: {
              '0.309.1': {
                name: 'stitchdevkit',
                version: '0.309.1',
                type: 'module',
                exports: { '.': './index.js' },
                devkitSupply: CURRENT_PACKAGE_SUPPLY,
                entrypoints: { update: './lib/entrypoints/update.js' },
                dist: {
                  tarball: `${url.origin}/stitchdevkit-0.309.1.tgz`,
                  shasum: releasedShasum,
                  integrity: releasedIntegrity,
                },
              },
            },
          });
        }
        if (url.pathname === '/stitchdevkit-0.309.1.tgz') {
          return new Response(released.bytes, {
            headers: { 'content-type': 'application/octet-stream' },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      const consumerRoot = path.join(workRoot, 'consumer');
      const backendDir = path.join(consumerRoot, 'packages/backend');
      const releaseDir = path.join(consumerRoot, 'scripts/release');
      await mkdir(backendDir, { recursive: true });
      await mkdir(releaseDir, { recursive: true });
      await mkdir(path.join(consumerRoot, '.devkit'), { recursive: true });

      const bunfigText = `[install]\nregistry = "${registry.url.origin}"\ncache = { dir = "${path.join(workRoot, 'bun-cache')}" }\n`;
      await writeFile(path.join(consumerRoot, 'bunfig.toml'), bunfigText);
      await writeFile(path.join(releaseDir, 'bunfig.toml'), bunfigText);

      const originalRootPkg = `${JSON.stringify(
        {
          name: 'ws-consumer',
          private: true,
          type: 'module',
          workspaces: ['packages/*'],
          scripts: { check: 'true', 'devkit:verify': 'devkit verify --gate .' },
          devDependencies: { stitchdevkit: '0.309.1' },
        },
        null,
        2,
      )}\n`;
      const originalBackendPkg = `${JSON.stringify(
        {
          name: '@ws-consumer/backend',
          private: true,
          dependencies: { stitchdevkit: '0.309.1' },
        },
        null,
        2,
      )}\n`;
      const originalReleasePkg = `${JSON.stringify(
        {
          name: 'ws-consumer-release',
          private: true,
          dependencies: { stitchdevkit: '0.309.1' },
        },
        null,
        2,
      )}\n`;
      await writeFile(path.join(consumerRoot, 'package.json'), originalRootPkg);
      await writeFile(path.join(backendDir, 'package.json'), originalBackendPkg);
      await writeFile(path.join(releaseDir, 'package.json'), originalReleasePkg);
      await writeFile(
        path.join(consumerRoot, '.gitignore'),
        'node_modules/\n.devkit/gates.json\n.devkit/dev-tarballs/\n.devkit/dev-delivery-restore.json\n',
      );
      await writeFile(
        path.join(consumerRoot, '.devkit/gate.json'),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            commands: ['bun run check'],
            impact: { excludedPaths: [] },
            attestationPath: '.devkit/gates.json',
          },
          null,
          2,
        )}\n`,
      );
      await writeFile(
        path.join(consumerRoot, '.passport.json'),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            identity: {
              repositoryId: 'owner/ws-consumer',
              project: 'ws-consumer',
              productName: 'WS Consumer',
            },
            presentation: { version: 1, icon: 'heroicons:cube' },
          },
          null,
          2,
        )}\n`,
      );

      for (const dir of [consumerRoot, releaseDir]) {
        const initInstall = await runFiniteCommand({
          argv: ['bun', 'install'],
          cwd: dir,
          environment: 'ambient',
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: 1024 * 1024 } },
          timeoutMs: 60_000,
        });
        expect(initInstall.exitCode, new TextDecoder().decode(initInstall.stderr)).toBe(
          0,
        );
      }

      requireProcessSync(['git', 'init', '-q'], consumerRoot);
      requireProcessSync(
        ['git', 'config', 'user.email', 'test@example.com'],
        consumerRoot,
      );
      requireProcessSync(['git', 'config', 'user.name', 'Test User'], consumerRoot);
      requireProcessSync(['git', 'add', '.'], consumerRoot);
      requireProcessSync(['git', 'commit', '-q', '-m', 'init'], consumerRoot);

      const originalRootLock = await readFile(
        path.join(consumerRoot, 'bun.lock'),
        'utf8',
      );
      const originalReleaseLock = await readFile(
        path.join(releaseDir, 'bun.lock'),
        'utf8',
      );

      const build1: PackedDevBuild = {
        version: '0.310.0',
        buildHash: sha256Hex('ws-consumer-dev-build-1'),
        generationName: formatDevGenerationName(
          '0.310.0',
          sha256Hex('ws-consumer-dev-build-1'),
        ),
        tarballName: 'stitchdevkit-0.310.0.tgz',
        tarballPath: devOne.tarballPath,
        suiteRoot: workRoot,
        release: async () => {},
      };
      const delivered1 = await deliverDevBuildToConsumer({
        consumerRoot,
        build: build1,
        confirm: true,
      });
      expect(delivered1.status).toBe('delivered');
      expect(await readFile(path.join(backendDir, 'package.json'), 'utf8')).toContain(
        `file:../../.devkit/dev-tarballs/stitchdevkit-dev-${build1.buildHash.slice(0, 12)}.tgz`,
      );
      expect(await readFile(path.join(releaseDir, 'package.json'), 'utf8')).toContain(
        `file:../../.devkit/dev-tarballs/stitchdevkit-dev-${build1.buildHash.slice(0, 12)}.tgz`,
      );

      const verified1 = await verifyInstalledConsumerRelease(consumerRoot);
      expect(verified1.source).toBe('npm');
      expect(verified1.version).toBe('0.310.0');
      expect(verified1.packageFiles).toEqual([
        'package.json',
        'packages/backend/package.json',
        'scripts/release/package.json',
      ]);
      const gate1 = await verifySelf({ root: consumerRoot });
      expect(gate1.gates).toBe('executed');
      const doctor1 = await doctorConsumer({ root: consumerRoot });
      expect(
        doctor1.checks.filter((check) => check.blocking && check.status === 'failed'),
      ).toEqual([]);
      expect(
        doctor1.checks.find((check) => check.id === 'dev-delivery-active'),
      ).toMatchObject({ status: 'warning', blocking: false });

      /* Re-delivering a newer working-tree build updates the hash while keeping pre-dev backups intact. */
      const build2: PackedDevBuild = {
        version: '0.310.0',
        buildHash: sha256Hex('ws-consumer-dev-build-2'),
        generationName: formatDevGenerationName(
          '0.310.0',
          sha256Hex('ws-consumer-dev-build-2'),
        ),
        tarballName: 'stitchdevkit-0.310.0.tgz',
        tarballPath: devTwo.tarballPath,
        suiteRoot: workRoot,
        release: async () => {},
      };
      const delivered2 = await deliverDevBuildToConsumer({
        consumerRoot,
        build: build2,
        confirm: true,
      });
      expect(delivered2.status).toBe('delivered');
      expect(
        await Bun.file(
          path.join(
            consumerRoot,
            `.devkit/dev-tarballs/stitchdevkit-dev-${build1.buildHash.slice(0, 12)}.tgz`,
          ),
        ).exists(),
      ).toBe(false);
      const verified2 = await verifyInstalledConsumerRelease(consumerRoot);
      expect(verified2.source).toBe('npm');
      if (verified2.source === 'npm') {
        expect(verified2.devDelivery?.buildHash).toBe(build2.buildHash);
        expect(verified2.devDelivery?.backedUpVersion).toBe('0.309.1');
      }

      /* Restore brings all three manifests and both lockfiles back byte-for-byte. */
      const restored = await restoreConsumerDevBuild({ consumerRoot, confirm: true });
      expect(restored.status).toBe('restored');
      expect(await readFile(path.join(consumerRoot, 'package.json'), 'utf8')).toBe(
        originalRootPkg,
      );
      expect(await readFile(path.join(backendDir, 'package.json'), 'utf8')).toBe(
        originalBackendPkg,
      );
      expect(await readFile(path.join(releaseDir, 'package.json'), 'utf8')).toBe(
        originalReleasePkg,
      );
      expect(await readFile(path.join(consumerRoot, 'bun.lock'), 'utf8')).toBe(
        originalRootLock,
      );
      expect(await readFile(path.join(releaseDir, 'bun.lock'), 'utf8')).toBe(
        originalReleaseLock,
      );
      expect(
        await Bun.file(
          path.join(consumerRoot, '.devkit/dev-delivery-restore.json'),
        ).exists(),
      ).toBe(false);
      const verifiedRestored = await verifyInstalledConsumerRelease(consumerRoot);
      expect(verifiedRestored.source).toBe('npm');
      expect(verifiedRestored.version).toBe('0.309.1');
      if (verifiedRestored.source === 'npm') {
        expect(verifiedRestored.devDelivery).toBeUndefined();
      }
    } finally {
      registry.stop(true);
    }
  }, 120_000);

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
    await writeNodeZone(targetRoot, 'inner\n');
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

  test('hides consumer .devkit dev-delivery artifacts via reversible .git/info/exclude fenced block for root and nested consumers without touching .gitignore or index', async () => {
    const workRoot = await tempRoot('dev-delivery-git-exclude-');
    const pkgSrc = path.join(workRoot, 'fake-pkg');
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

    const repoRoot = path.join(workRoot, 'repo');
    const nestedConsumer = path.join(repoRoot, 'scripts/release');
    await mkdir(nestedConsumer, { recursive: true });
    await writeFile(
      path.join(repoRoot, 'package.json'),
      `${JSON.stringify({ name: 'root-consumer', private: true }, null, 2)}\n`,
    );
    await writeFile(
      path.join(nestedConsumer, 'package.json'),
      `${JSON.stringify({ name: 'nested-consumer', private: true }, null, 2)}\n`,
    );
    const originalGitignore = 'node_modules/\n';
    await writeFile(path.join(repoRoot, '.gitignore'), originalGitignore);

    requireProcessSync(['git', 'init', '-q'], repoRoot);
    requireProcessSync(['git', 'config', 'user.email', 'test@example.com'], repoRoot);
    requireProcessSync(['git', 'config', 'user.name', 'Test User'], repoRoot);
    requireProcessSync(['git', 'add', '.'], repoRoot);
    requireProcessSync(['git', 'commit', '-q', '-m', 'init'], repoRoot);

    const excludeFile = path.join(repoRoot, '.git/info/exclude');
    const initialExclude = '# custom local rule\n*.local-scratch\n';
    await writeFile(excludeFile, initialExclude, 'utf8');

    const build1 = makeFakeBuild(workRoot, 'exclude-1');
    const build2 = makeFakeBuild(workRoot, 'exclude-2');

    // Dry-run writes nothing to .git/info/exclude.
    expect(
      (
        await deliverDevBuildToConsumer({
          consumerRoot: repoRoot,
          build: build1,
          confirm: false,
        })
      ).status,
    ).toBe('dry-run');
    expect(await readFile(excludeFile, 'utf8')).toBe(initialExclude);

    // Deliver to root consumer hides /.devkit/dev-delivery-restore.json and /.devkit/dev-tarballs/ from git status.
    expect(
      (
        await deliverDevBuildToConsumer({
          consumerRoot: repoRoot,
          build: build1,
          confirm: true,
        })
      ).status,
    ).toBe('delivered');
    const excludeAfterRoot = await readFile(excludeFile, 'utf8');
    expect(excludeAfterRoot).toContain('# custom local rule\n*.local-scratch\n');
    expect(excludeAfterRoot).toContain(
      '# stitchdevkit-dev-delivery:start\n/.devkit/dev-delivery-restore.json\n/.devkit/dev-tarballs/\n# stitchdevkit-dev-delivery:end\n',
    );
    expect(await readFile(path.join(repoRoot, '.gitignore'), 'utf8')).toBe(
      originalGitignore,
    );
    expect(
      requireProcessSync(['git', 'diff', '--cached', '--name-only'], repoRoot).trim(),
    ).toBe('');
    const statusAfterRoot = requireProcessSync(
      ['git', 'status', '--porcelain'],
      repoRoot,
    );
    expect(statusAfterRoot).not.toContain('.devkit/');

    // Re-delivery is idempotent (no duplicate block or entries).
    expect(
      (
        await deliverDevBuildToConsumer({
          consumerRoot: repoRoot,
          build: build2,
          confirm: true,
        })
      ).status,
    ).toBe('delivered');
    expect(await readFile(excludeFile, 'utf8')).toBe(excludeAfterRoot);

    // Deliver to nested consumer appends relative anchored paths to the same fenced block.
    expect(
      (
        await deliverDevBuildToConsumer({
          consumerRoot: nestedConsumer,
          build: build2,
          confirm: true,
        })
      ).status,
    ).toBe('delivered');
    const excludeAfterNested = await readFile(excludeFile, 'utf8');
    expect(excludeAfterNested).toContain(
      '/scripts/release/.devkit/dev-delivery-restore.json\n',
    );
    expect(excludeAfterNested).toContain('/scripts/release/.devkit/dev-tarballs/\n');
    const statusAfterNested = requireProcessSync(
      ['git', 'status', '--porcelain'],
      repoRoot,
    );
    expect(statusAfterNested).not.toContain('.devkit/');

    // Restoring only the nested consumer removes only its entries and keeps the root entries.
    expect(
      (await restoreConsumerDevBuild({ consumerRoot: nestedConsumer, confirm: true }))
        .status,
    ).toBe('restored');
    const excludeAfterNestedRestore = await readFile(excludeFile, 'utf8');
    expect(excludeAfterNestedRestore).toBe(excludeAfterRoot);

    // Restoring the root consumer removes the empty fenced block completely and preserves pre-existing lines.
    expect(
      (await restoreConsumerDevBuild({ consumerRoot: repoRoot, confirm: true })).status,
    ).toBe('restored');
    expect(await readFile(excludeFile, 'utf8')).toBe(initialExclude);
    expect(await readFile(path.join(repoRoot, '.gitignore'), 'utf8')).toBe(
      originalGitignore,
    );
    expect(
      requireProcessSync(['git', 'diff', '--cached', '--name-only'], repoRoot).trim(),
    ).toBe('');
  });

  test('installs nested standalone boundaries before consumer root so root prepare scripts running --frozen-lockfile in nested templates pass', async () => {
    const workRoot = await tempRoot('dev-delivery-nested-prepare-');
    const pkgSrc = path.join(workRoot, 'fake-pkg');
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

    const consumerRoot = path.join(workRoot, 'monorepo');
    const nestedTemplate = path.join(consumerRoot, 'packages/starter/template');
    await mkdir(nestedTemplate, { recursive: true });
    const build1 = makeFakeBuild(workRoot, 'nested-prep-1');
    const build2 = makeFakeBuild(workRoot, 'nested-prep-2');

    // Seed both root and nested template with a local tarball + bun.lock so root prepare can verify --frozen-lockfile.
    const initialTarball = path.join(workRoot, 'stitchdevkit-0.297.0.tgz');
    await writeFile(
      path.join(consumerRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'root-with-prepare',
          private: true,
          scripts: {
            prepare: 'bun install --frozen-lockfile --cwd packages/starter/template',
          },
          devDependencies: {
            stitchdevkit: `file:${path.relative(consumerRoot, initialTarball)}`,
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(nestedTemplate, 'package.json'),
      `${JSON.stringify(
        {
          name: 'nested-template',
          private: true,
          devDependencies: {
            stitchdevkit: `file:${path.relative(nestedTemplate, initialTarball)}`,
          },
        },
        null,
        2,
      )}\n`,
    );
    for (const dir of [nestedTemplate, consumerRoot]) {
      const seed = await runFiniteCommand({
        argv: ['bun', 'install'],
        cwd: dir,
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 1024 * 1024 } },
        timeoutMs: 60_000,
      });
      expect(seed.exitCode, new TextDecoder().decode(seed.stderr)).toBe(0);
    }

    const delivered1 = await deliverDevBuildToConsumer({
      consumerRoot,
      build: build1,
      confirm: true,
    });
    expect(delivered1.status).toBe('delivered');
    const delivered2 = await deliverDevBuildToConsumer({
      consumerRoot,
      build: build2,
      confirm: true,
    });
    expect(delivered2.status).toBe('delivered');
    const restored = await restoreConsumerDevBuild({ consumerRoot, confirm: true });
    expect(restored.status).toBe('restored');
  });

  test('preserves live package.json script edits on dev:restore while restoring untouched manifests byte-for-byte', async () => {
    const workRoot = await tempRoot('dev-delivery-preserve-edits-');
    const pkgSrc = path.join(workRoot, 'fake-pkg');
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
    const initialTarball = path.join(workRoot, 'stitchdevkit-0.297.0.tgz');
    const build = makeFakeBuild(workRoot, 'preserve-edits');

    // Case 1: Untouched manifest with custom single-line array formatting restores byte-for-byte.
    const untouchedRoot = path.join(workRoot, 'untouched');
    await mkdir(untouchedRoot, { recursive: true });
    const untouchedOriginal = `{\n  "name": "untouched-consumer",\n  "keywords": ["one", "two"],\n  "devDependencies": {\n    "stitchdevkit": "file:${path.relative(untouchedRoot, initialTarball)}"\n  }\n}\n`;
    await writeFile(path.join(untouchedRoot, 'package.json'), untouchedOriginal);
    await deliverDevBuildToConsumer({
      consumerRoot: untouchedRoot,
      build,
      confirm: true,
    });
    await restoreConsumerDevBuild({ consumerRoot: untouchedRoot, confirm: true });
    expect(await readFile(path.join(untouchedRoot, 'package.json'), 'utf8')).toBe(
      untouchedOriginal,
    );

    // Case 2: Manifest whose scripts were edited while dev:deliver was active keeps those edits and reverts only stitchdevkit.
    const editedRoot = path.join(workRoot, 'edited');
    await mkdir(editedRoot, { recursive: true });
    const originalSpec = `file:${path.relative(editedRoot, initialTarball)}`;
    const EditedManifestSchema = z.looseObject({
      scripts: z.record(z.string(), z.string()),
      devDependencies: z.record(z.string(), z.string()),
    });
    await writeFile(
      path.join(editedRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'edited-consumer',
          private: true,
          scripts: { lint: 'biome check . && devkit quality check' },
          devDependencies: { stitchdevkit: originalSpec },
        },
        null,
        2,
      )}\n`,
    );
    await deliverDevBuildToConsumer({ consumerRoot: editedRoot, build, confirm: true });
    const livePkg = EditedManifestSchema.parse(
      JSON.parse(await readFile(path.join(editedRoot, 'package.json'), 'utf8')),
    );
    livePkg.scripts.lint = 'devkit quality check';
    livePkg.scripts.gate = 'bun run check && bun run lint';
    await writeFile(
      path.join(editedRoot, 'package.json'),
      `${JSON.stringify(livePkg, null, 2)}\n`,
    );
    const restored = await restoreConsumerDevBuild({
      consumerRoot: editedRoot,
      confirm: true,
    });
    expect(restored.status).toBe('restored');
    const finalPkg = EditedManifestSchema.parse(
      JSON.parse(await readFile(path.join(editedRoot, 'package.json'), 'utf8')),
    );
    expect(finalPkg.scripts).toEqual({
      lint: 'devkit quality check',
      gate: 'bun run check && bun run lint',
    });
    expect(finalPkg.devDependencies.stitchdevkit).toBe(originalSpec);
    expect(
      await readFile(path.join(editedRoot, 'node_modules/stitchdevkit/index.js'), 'utf8'),
    ).toBe('export const dev = true;\n');

    // Case 3: Same-version dev build in hoisted linker mode restores the original released bytes in node_modules.
    const sameVersionSrc = path.join(workRoot, 'same-version-dev-pkg');
    await mkdir(sameVersionSrc, { recursive: true });
    await writeFile(
      path.join(sameVersionSrc, 'package.json'),
      JSON.stringify({ name: 'stitchdevkit', version: '0.297.0', main: './index.js' }),
    );
    await writeFile(
      path.join(sameVersionSrc, 'index.js'),
      'export const dev = "dev-same-version";\n',
    );
    const sameVersionOut = path.join(workRoot, 'same-version-out');
    await mkdir(sameVersionOut, { recursive: true });
    const packedSame = await runFiniteCommand({
      argv: ['bun', 'pm', 'pack', '--destination', sameVersionOut, '--quiet'],
      cwd: sameVersionSrc,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 * 1024 } },
      timeoutMs: 60_000,
    });
    expect(packedSame.exitCode).toBe(0);
    const sameVersionBuild: PackedDevBuild = {
      ...makeFakeBuild(workRoot, 'same-version'),
      tarballPath: path.join(sameVersionOut, 'stitchdevkit-0.297.0.tgz'),
    };
    const hoistedRoot = path.join(workRoot, 'hoisted-same-version');
    await mkdir(hoistedRoot, { recursive: true });
    await writeFile(
      path.join(hoistedRoot, 'bunfig.toml'),
      '[install]\nlinker = "hoisted"\n',
    );
    await writeFile(
      path.join(hoistedRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'hoisted-same-version-consumer',
          private: true,
          devDependencies: {
            stitchdevkit: `file:${path.relative(hoistedRoot, initialTarball)}`,
          },
        },
        null,
        2,
      )}\n`,
    );
    const seedHoisted = await runFiniteCommand({
      argv: ['bun', 'install'],
      cwd: hoistedRoot,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 * 1024 } },
      timeoutMs: 60_000,
    });
    expect(seedHoisted.exitCode, new TextDecoder().decode(seedHoisted.stderr)).toBe(0);
    await deliverDevBuildToConsumer({
      consumerRoot: hoistedRoot,
      build: sameVersionBuild,
      confirm: true,
    });
    expect(
      await readFile(
        path.join(hoistedRoot, 'node_modules/stitchdevkit/index.js'),
        'utf8',
      ),
    ).toBe('export const dev = "dev-same-version";\n');
    await restoreConsumerDevBuild({ consumerRoot: hoistedRoot, confirm: true });
    expect(
      await readFile(
        path.join(hoistedRoot, 'node_modules/stitchdevkit/index.js'),
        'utf8',
      ),
    ).toBe('export const dev = true;\n');
  });
});
