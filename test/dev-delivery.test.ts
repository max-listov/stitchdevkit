import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { NODE_MULTICALL_BINARY } from '../packages/sdk/release/src/host-apps/install.ts';
import { parseHostAppsInstallOptions } from '../packages/sdk/release/src/host-apps/install-cli-options.ts';
import { hostAppsPlatformPaths } from '../packages/sdk/release/src/host-apps/paths.ts';
import { readInstalledAppsVersion } from '../packages/sdk/release/src/node/commands/export-inventory.ts';
import {
  NodeStateLockTimeoutError,
  withNodeStateLock,
} from '../packages/sdk/release/src/node/state-lock.ts';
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
import { verifySelf } from '../packages/sdk/src/accountability/verify.ts';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import { runFiniteCommand } from '../packages/sdk/src/command.ts';
import { verifyInstalledConsumerRelease } from '../packages/sdk/src/consumer-verify.ts';
import { doctorConsumer } from '../packages/sdk/src/doctor.ts';
import { packageTreeSource } from '../packages/sdk/src/package-preview.ts';
import { previewPackage } from '../packages/sdk/src/package-preview-add.ts';
import { retirePackagePreview } from '../packages/sdk/src/package-preview-retire.ts';
import { CURRENT_PACKAGE_SUPPLY } from '../packages/sdk/src/package-supply-contract.ts';
import { assertDevDeliveryTarget } from '../scripts/dev-delivery/delivery-target.ts';
import {
  deliverDevBuildLocally,
  restoreLocalDevBuild,
} from '../scripts/dev-delivery/local-node.ts';
import { assertSafeSshHost, type PackedDevBuild } from '../scripts/dev-delivery/pack.ts';
import {
  buildSshDeliverScript,
  buildSshRestoreScript,
} from '../scripts/dev-delivery/ssh-scripts.ts';
import { deliverDevkitPreviewToConsumers } from '../scripts/dev-delivery.ts';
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

  test('a preview judges every consumer before it writes the first', async () => {
    const workRoot = await tempRoot('dev-delivery-preview-all-or-none-');
    const pkgSrc = path.join(workRoot, 'fake-sdk');
    const pinned = path.join(workRoot, 'pinned');
    const unpinned = path.join(workRoot, 'unpinned');
    for (const dir of [pkgSrc, pinned, unpinned]) await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(pkgSrc, 'package.json'),
      JSON.stringify({ name: 'stitchdevkit', version: '0.297.0' }),
    );
    const packed = await runFiniteCommand({
      argv: ['bun', 'pm', 'pack', '--destination', workRoot, '--quiet'],
      cwd: pkgSrc,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 * 1024 } },
      timeoutMs: 60_000,
    });
    expect(packed.exitCode).toBe(0);
    const tarballPath = path.join(workRoot, 'stitchdevkit-0.297.0.tgz');
    const buildHash = sha256Hex(await readFile(tarballPath));
    const pinnedManifest = `${JSON.stringify({ name: 'pinned', private: true, devDependencies: { stitchdevkit: '0.297.0' } }, null, 2)}\n`;
    await writeFile(path.join(pinned, 'package.json'), pinnedManifest);
    await writeFile(
      path.join(unpinned, 'package.json'),
      `${JSON.stringify({ name: 'unpinned', private: true }, null, 2)}\n`,
    );
    const input = {
      build: { buildHash, tarballPath },
      source: await packageTreeSource(path.resolve(import.meta.dir, '..')),
      confirm: true,
    };
    await expect(
      deliverDevkitPreviewToConsumers({ ...input, consumerRoots: [pinned, unpinned] }),
    ).rejects.toThrow('package-preview-undeclared');
    expect(await readFile(path.join(pinned, 'package.json'), 'utf8')).toBe(
      pinnedManifest,
    );
    expect(
      await Bun.file(path.join(pinned, '.devkit/previews/stitchdevkit.json')).exists(),
    ).toBe(false);
  });

  test('aligns workspace and standalone manifests on DevKit preview, supports repeat preview, passes doctor and verify, and retires cleanly', async () => {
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
        'node_modules/\n.devkit/gates.json\n',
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

      const treeSource = { commit: 'e'.repeat(40), dirty: true };
      const build1 = {
        buildHash: sha256Hex(devOne.bytes),
        tarballPath: devOne.tarballPath,
      };
      const [delivered1] = await deliverDevkitPreviewToConsumers({
        consumerRoots: [consumerRoot],
        build: build1,
        source: treeSource,
        confirm: true,
      });
      expect(delivered1?.status).toBe('previewed');
      expect(await readFile(path.join(backendDir, 'package.json'), 'utf8')).toContain(
        `file:../../vendor/stitchdevkit/stitchdevkit-preview-${build1.buildHash.slice(0, 12)}.tgz`,
      );
      expect(await readFile(path.join(releaseDir, 'package.json'), 'utf8')).toContain(
        `file:../../vendor/stitchdevkit/stitchdevkit-preview-${build1.buildHash.slice(0, 12)}.tgz`,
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
        doctor1.checks.find((check) => check.id === 'devkit-preview-active'),
      ).toMatchObject({ status: 'warning', blocking: false });
      expect(doctor1.checks.some((check) => check.id === 'package-preview-active')).toBe(
        false,
      );

      /* Repeating preview replaces the archive while keeping the original npmVersion and declaredSpecs. */
      const build2 = {
        buildHash: sha256Hex(devTwo.bytes),
        tarballPath: devTwo.tarballPath,
      };
      const [delivered2] = await deliverDevkitPreviewToConsumers({
        consumerRoots: [consumerRoot],
        build: build2,
        source: treeSource,
        confirm: true,
      });
      expect(delivered2?.status).toBe('previewed');
      expect(
        await Bun.file(
          path.join(
            consumerRoot,
            `vendor/stitchdevkit/stitchdevkit-preview-${build1.buildHash.slice(0, 12)}.tgz`,
          ),
        ).exists(),
      ).toBe(false);
      const verified2 = await verifyInstalledConsumerRelease(consumerRoot);
      expect(verified2.source).toBe('npm');
      if (verified2.source === 'npm') {
        expect(verified2.devDelivery?.buildHash).toBe(build2.buildHash);
        expect(verified2.devDelivery?.backedUpVersion).toBe('0.309.1');
      }

      /* Retire restores all three manifests to their original 0.309.1 specs and removes overrides/receipt/archive. */
      const retired = await retirePackagePreview({
        consumerRoot,
        name: 'stitchdevkit',
        confirm: true,
      });
      expect(retired.status).toBe('retired');
      expect(
        JSON.parse(await readFile(path.join(consumerRoot, 'package.json'), 'utf8')),
      ).toEqual(JSON.parse(originalRootPkg));
      expect(await readFile(path.join(backendDir, 'package.json'), 'utf8')).toBe(
        originalBackendPkg,
      );
      expect(
        JSON.parse(await readFile(path.join(releaseDir, 'package.json'), 'utf8')),
      ).toEqual(JSON.parse(originalReleasePkg));
      expect(
        await Bun.file(
          path.join(consumerRoot, '.devkit/previews/stitchdevkit.json'),
        ).exists(),
      ).toBe(false);
      expect(
        await Bun.file(
          path.join(
            consumerRoot,
            `vendor/stitchdevkit/stitchdevkit-preview-${build2.buildHash.slice(0, 12)}.tgz`,
          ),
        ).exists(),
      ).toBe(false);
      for (const dir of [consumerRoot, releaseDir]) {
        const frozen = await runFiniteCommand({
          argv: ['bun', 'install', '--frozen-lockfile'],
          cwd: dir,
          environment: 'ambient',
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: 1024 * 1024 } },
          timeoutMs: 60_000,
        });
        expect(frozen.exitCode, new TextDecoder().decode(frozen.stderr)).toBe(0);
      }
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

  test('installs nested standalone boundaries before consumer root so root prepare scripts running --frozen-lockfile in nested templates pass', async () => {
    const workRoot = await tempRoot('dev-delivery-nested-prepare-');
    const packFake = async (label: string) => {
      const pkgSrc = path.join(workRoot, `fake-pkg-${label}`);
      const pkgOut = path.join(workRoot, `fake-out-${label}`);
      await mkdir(pkgSrc, { recursive: true });
      await mkdir(pkgOut, { recursive: true });
      await writeFile(
        path.join(pkgSrc, 'package.json'),
        JSON.stringify({ name: 'stitchdevkit', version: '0.297.0', main: './index.js' }),
      );
      await writeFile(
        path.join(pkgSrc, 'index.js'),
        `export const dev = ${JSON.stringify(label)};\n`,
      );
      const packed = await runFiniteCommand({
        argv: ['bun', 'pm', 'pack', '--destination', pkgOut, '--quiet'],
        cwd: pkgSrc,
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 1024 * 1024 } },
        timeoutMs: 60_000,
      });
      expect(packed.exitCode).toBe(0);
      const tarballPath = path.join(pkgOut, 'stitchdevkit-0.297.0.tgz');
      return { tarballPath, buildHash: sha256Hex(await readFile(tarballPath)) };
    };
    const build1 = await packFake('one');
    const build2 = await packFake('two');

    const consumerRoot = path.join(workRoot, 'monorepo');
    const nestedTemplate = path.join(consumerRoot, 'packages/starter/template');
    await mkdir(nestedTemplate, { recursive: true });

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
            stitchdevkit: `file:${path.relative(consumerRoot, build1.tarballPath)}`,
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
            stitchdevkit: `file:${path.relative(nestedTemplate, build1.tarballPath)}`,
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

    const source = { commit: 'f'.repeat(40), dirty: false };
    expect(
      (
        await deliverDevkitPreviewToConsumers({
          consumerRoots: [consumerRoot],
          build: build1,
          source,
          confirm: true,
        })
      )[0]?.status,
    ).toBe('previewed');
    expect(
      (
        await deliverDevkitPreviewToConsumers({
          consumerRoots: [consumerRoot],
          build: build2,
          source,
          confirm: true,
        })
      )[0]?.status,
    ).toBe('previewed');
    expect(
      (
        await retirePackagePreview({
          consumerRoot,
          name: 'stitchdevkit',
          confirm: true,
        })
      ).status,
    ).toBe('retired');
  });

  test('preserves live package.json formatting and edits on retire and replaces same-version bytes in hoisted mode without removing node_modules', async () => {
    const workRoot = await tempRoot('dev-delivery-preserve-edits-');
    const packFake = async (label: string, body: string) => {
      const pkgSrc = path.join(workRoot, `fake-pkg-${label}`);
      const pkgOut = path.join(workRoot, `fake-out-${label}`);
      await mkdir(pkgSrc, { recursive: true });
      await mkdir(pkgOut, { recursive: true });
      await writeFile(
        path.join(pkgSrc, 'package.json'),
        JSON.stringify({ name: 'stitchdevkit', version: '0.297.0', main: './index.js' }),
      );
      await writeFile(path.join(pkgSrc, 'index.js'), body);
      const packed = await runFiniteCommand({
        argv: ['bun', 'pm', 'pack', '--destination', pkgOut, '--quiet'],
        cwd: pkgSrc,
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 1024 * 1024 } },
        timeoutMs: 60_000,
      });
      expect(packed.exitCode).toBe(0);
      const tarballPath = path.join(pkgOut, 'stitchdevkit-0.297.0.tgz');
      return { tarballPath, buildHash: sha256Hex(await readFile(tarballPath)) };
    };
    const initial = await packFake('initial', 'export const dev = true;\n');
    const previewOne = await packFake('same-v1', 'export const dev = "preview-v1";\n');
    const previewTwo = await packFake('same-v2', 'export const dev = "preview-v2";\n');

    // Case 1: Single-line array formatting survives preview add + retire (jsonc-parser unpin).
    const untouchedRoot = path.join(workRoot, 'untouched');
    await mkdir(untouchedRoot, { recursive: true });
    const untouchedOriginal = `{\n  "name": "untouched-consumer",\n  "keywords": ["one", "two"],\n  "devDependencies": {\n    "stitchdevkit": "file:${path.relative(untouchedRoot, initial.tarballPath)}"\n  }\n}\n`;
    await writeFile(path.join(untouchedRoot, 'package.json'), untouchedOriginal);
    await previewPackage({
      consumerRoot: untouchedRoot,
      source: previewOne.tarballPath,
      sha256: previewOne.buildHash,
      confirm: true,
    });
    await retirePackagePreview({
      consumerRoot: untouchedRoot,
      name: 'stitchdevkit',
      confirm: true,
    });
    const afterUntouched = await readFile(
      path.join(untouchedRoot, 'package.json'),
      'utf8',
    );
    expect(afterUntouched).toContain('"keywords": ["one", "two"]');
    expect(JSON.parse(afterUntouched)).toEqual(JSON.parse(untouchedOriginal));

    // Case 2: Live script edits survive retire, and same-version hoisted bytes update across v1 -> v2 -> initial.
    const hoistedRoot = path.join(workRoot, 'hoisted-same-version');
    await mkdir(hoistedRoot, { recursive: true });
    await writeFile(
      path.join(hoistedRoot, 'bunfig.toml'),
      '[install]\nlinker = "hoisted"\n',
    );
    const originalSpec = `file:${path.relative(hoistedRoot, initial.tarballPath)}`;
    const EditedManifestSchema = z.looseObject({
      scripts: z.record(z.string(), z.string()),
      devDependencies: z.record(z.string(), z.string()),
    });
    await writeFile(
      path.join(hoistedRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'hoisted-same-version-consumer',
          private: true,
          scripts: { lint: 'biome check . && devkit quality check' },
          devDependencies: { stitchdevkit: originalSpec },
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
    await previewPackage({
      consumerRoot: hoistedRoot,
      source: previewOne.tarballPath,
      sha256: previewOne.buildHash,
      confirm: true,
    });
    expect(
      await readFile(
        path.join(hoistedRoot, 'node_modules/stitchdevkit/index.js'),
        'utf8',
      ),
    ).toBe('export const dev = "preview-v1";\n');
    await previewPackage({
      consumerRoot: hoistedRoot,
      source: previewTwo.tarballPath,
      sha256: previewTwo.buildHash,
      confirm: true,
    });
    expect(
      await readFile(
        path.join(hoistedRoot, 'node_modules/stitchdevkit/index.js'),
        'utf8',
      ),
    ).toBe('export const dev = "preview-v2";\n');
    const livePkg = EditedManifestSchema.parse(
      JSON.parse(await readFile(path.join(hoistedRoot, 'package.json'), 'utf8')),
    );
    livePkg.scripts.gate = 'bun run check && bun run lint';
    await writeFile(
      path.join(hoistedRoot, 'package.json'),
      `${JSON.stringify(livePkg, null, 2)}\n`,
    );
    await retirePackagePreview({
      consumerRoot: hoistedRoot,
      name: 'stitchdevkit',
      confirm: true,
    });
    const finalPkg = EditedManifestSchema.parse(
      JSON.parse(await readFile(path.join(hoistedRoot, 'package.json'), 'utf8')),
    );
    expect(finalPkg.scripts.gate).toBe('bun run check && bun run lint');
    expect(finalPkg.devDependencies.stitchdevkit).toBe(originalSpec);
    expect(
      await readFile(
        path.join(hoistedRoot, 'node_modules/stitchdevkit/index.js'),
        'utf8',
      ),
    ).toBe('export const dev = true;\n');
  });

  test('serializes dev delivery on the node-update lock, writes the surface hold before apply, and rolls back only a newly created hold on failure', async () => {
    const workRoot = await tempRoot('dev-delivery-lock-hold-');
    const targetRoot = path.join(workRoot, 'node');
    await writeNodeZone(targetRoot, 'outer\n');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await mkdir(paths.stateRoot, { recursive: true });
    await mkdir(path.join(paths.libraryRoot, '0.297.0'), { recursive: true });
    await writeFile(
      path.join(paths.libraryRoot, '0.297.0', NODE_MULTICALL_BINARY),
      'signed-0.297.0-bytes',
    );
    await symlink(
      path.join(paths.libraryRoot, '0.297.0'),
      path.join(paths.libraryRoot, 'current'),
    );
    await writeFile(
      paths.profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'outer-race-node',
        environment: 'production',
        stateRoot: paths.stateRoot,
      }),
    );

    const build1 = makeFakeBuild(workRoot, 'lock-one');
    const build2 = makeFakeBuild(workRoot, 'lock-two');

    // 1. Contention with a concurrent node-update lock refuses before touching hold or apply.
    let applyCalledUnderLock = false;
    await withNodeStateLock(
      { stateRoot: paths.stateRoot, name: 'node-update' },
      async () => {
        await expect(
          deliverDevBuildLocally({
            build: build1,
            confirm: true,
            allowProduction: true,
            platform: 'linux',
            targetRoot,
            lockWaitMs: 60,
            apply: async () => {
              applyCalledUnderLock = true;
              return { ok: true, detail: 'should never run while locked' };
            },
          }),
        ).rejects.toBeInstanceOf(NodeStateLockTimeoutError);
      },
    );
    expect(applyCalledUnderLock).toBe(false);
    expect(await readNodeSurfaceHold(paths.stateRoot)).toBeNull();

    // 2. Fresh delivery writes surface-hold.json BEFORE apply() runs, and rolls it back if apply() fails.
    const holdsSeenDuringFailedApply: (string | null)[] = [];
    await expect(
      deliverDevBuildLocally({
        build: build1,
        confirm: true,
        allowProduction: true,
        platform: 'linux',
        targetRoot,
        apply: async () => {
          holdsSeenDuringFailedApply.push(
            (await readNodeSurfaceHold(paths.stateRoot))?.reason ?? null,
          );
          return { ok: false, detail: 'simulated apply refusal' };
        },
      }),
    ).rejects.toThrow('dev-delivery-apply-failed: simulated apply refusal');
    expect(holdsSeenDuringFailedApply[0]).toContain(build1.buildHash.slice(0, 12));
    expect(await readNodeSurfaceHold(paths.stateRoot)).toBeNull();
    expect(await readNodeDevBuild(paths.stateRoot)).toBeNull();

    // 3. Successful fresh delivery keeps hold created before apply(), and a failed repeat delivery preserves it.
    const holdsSeenDuringGoodApply: (string | null)[] = [];
    const delivered = await deliverDevBuildLocally({
      build: build1,
      confirm: true,
      allowProduction: true,
      platform: 'linux',
      targetRoot,
      apply: async (applyInput) => {
        holdsSeenDuringGoodApply.push(
          (await readNodeSurfaceHold(paths.stateRoot))?.reason ?? null,
        );
        const slot = formatDevGenerationName(
          applyInput.version,
          applyInput.devBuildHash ?? build1.buildHash,
        );
        const slotDir = path.join(paths.libraryRoot, slot);
        await mkdir(slotDir, { recursive: true });
        await writeFile(path.join(slotDir, NODE_MULTICALL_BINARY), `bytes-${slot}`);
        const currentLink = path.join(paths.libraryRoot, 'current');
        const tmpLink = `${currentLink}.tmp`;
        await symlink(slotDir, tmpLink);
        await rename(tmpLink, currentLink);
        return { ok: true, detail: `installed ${slot}` };
      },
    });
    expect(delivered.status).toBe('delivered');
    expect(delivered.holdCreatedByDevDelivery).toBe(true);
    expect(holdsSeenDuringGoodApply[0]).toContain(build1.buildHash.slice(0, 12));
    expect((await readNodeSurfaceHold(paths.stateRoot))?.reason).toContain(
      build1.buildHash.slice(0, 12),
    );

    await expect(
      deliverDevBuildLocally({
        build: build2,
        confirm: true,
        allowProduction: true,
        platform: 'linux',
        targetRoot,
        apply: async () => {
          throw new Error('simulated repeat apply crash');
        },
      }),
    ).rejects.toThrow('simulated repeat apply crash');
    // Pre-existing dev hold stays intact because build1 is still active on the node.
    expect((await readNodeSurfaceHold(paths.stateRoot))?.reason).toContain(
      build1.buildHash.slice(0, 12),
    );
  });
});
