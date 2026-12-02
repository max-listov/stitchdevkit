import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { CONSUMER_UPDATE_LOCK_FILE } from '../../src/consumer-update/owner-state.ts';
import {
  ACTION_REQUIRED_EXIT,
  DEVKIT_PACKAGE_NAME,
  requireExitZero,
  runFiniteCommand,
} from '../../src/index.ts';
import {
  CURRENT_PACKAGE_SUPPLY,
  PACKAGE_IMPORT_INVENTORY,
  PACKED_UPDATER_BIN,
} from '../../src/package-supply-contract.ts';
import { presentConsumerUpdate } from '../src/consumer-update/cli.ts';
import { runConsumerUpdate } from '../src/consumer-update/run.ts';
import type { HostAppsProfile } from '../src/host-apps/profile.ts';
import { readNodeProfileStateRoot } from '../src/node/profile-state-root.ts';
import { readNodeRunPolicy } from '../src/node/run-policy.ts';
import { readNodeRunQueuePolicy } from '../src/node/run-queue-policy.ts';

const tempRoot = temporaryRoots();

async function packFakeDevkitTarball(
  workRoot: string,
  version: string,
): Promise<{ tarballBytes: Uint8Array; integrity: string; tarballName: string }> {
  const pkgDir = path.join(workRoot, `pkg-${version}`);
  await mkdir(path.join(pkgDir, 'lib/entrypoints'), { recursive: true });
  await writeFile(
    path.join(pkgDir, 'package.json'),
    `${JSON.stringify(
      {
        name: DEVKIT_PACKAGE_NAME,
        version,
        type: 'module',
        main: './index.js',
        entrypoints: { update: PACKED_UPDATER_BIN },
        devkitSupply: CURRENT_PACKAGE_SUPPLY,
        dependencies: {},
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  await writeFile(
    path.join(pkgDir, 'index.js'),
    `export const version = '${version}';\n`,
  );
  await writeFile(path.join(pkgDir, 'lib/entrypoints/update.js'), '// updater stub\n');
  await writeFile(
    path.join(pkgDir, PACKAGE_IMPORT_INVENTORY),
    `${JSON.stringify({ schema: 'devkit-package-imports/v1', imports: {} })}\n`,
  );
  const packed = await runFiniteCommand({
    argv: ['bun', 'pm', 'pack', '--destination', workRoot, '--quiet'],
    cwd: pkgDir,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1024 * 1024 } },
    timeoutMs: 60_000,
  });
  requireExitZero(packed, 'pack fake devkit');
  const tarballName = `${DEVKIT_PACKAGE_NAME}-${version}.tgz`;
  const tarballBytes = new Uint8Array(await readFile(path.join(workRoot, tarballName)));
  const sha512 = createHash('sha512').update(tarballBytes).digest('base64');
  return { tarballBytes, integrity: `sha512-${sha512}`, tarballName };
}

async function startLocalNpmRegistry(
  workRoot: string,
  versions: readonly string[],
): Promise<{ url: string; close: () => void }> {
  const tarballs = new Map<string, { bytes: Uint8Array; integrity: string }>();
  for (const version of versions) {
    const packed = await packFakeDevkitTarball(workRoot, version);
    tarballs.set(version, { bytes: packed.tarballBytes, integrity: packed.integrity });
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const base = `http://127.0.0.1:${server.port}`;
      if (url.pathname === `/${DEVKIT_PACKAGE_NAME}`) {
        const versionsMap: Record<string, unknown> = {};
        for (const [version, entry] of tarballs) {
          versionsMap[version] = {
            name: DEVKIT_PACKAGE_NAME,
            version,
            dependencies: {},
            dist: {
              tarball: `${base}/tarballs/${DEVKIT_PACKAGE_NAME}-${version}.tgz`,
              integrity: entry.integrity,
            },
          };
        }
        return Response.json({
          name: DEVKIT_PACKAGE_NAME,
          'dist-tags': { latest: versions.at(-1) },
          versions: versionsMap,
        });
      }
      const match = /^\/tarballs\/stitchdevkit-([0-9]+\.[0-9]+\.[0-9]+)\.tgz$/.exec(
        url.pathname,
      );
      if (match?.[1]) {
        const entry = tarballs.get(match[1]);
        if (entry) {
          return new Response(Buffer.from(entry.bytes), {
            headers: { 'content-type': 'application/gzip' },
          });
        }
      }
      return new Response('not found', { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    close: () => {
      server.stop(true);
    },
  };
}

function makeGithubHostProfile(stateRoot: string): HostAppsProfile {
  return {
    schema: 'host-apps-profile/v1',
    mode: 'pm2',
    nodeId: 'test-node',
    environment: 'development',
    stateRoot,
    surfaceUpdateSource: {
      kind: 'github-releases',
      repository: 'example/stitchdevkit',
    },
  };
}

describe('devkit consumer-update on github-releases machines without origin-profile', () => {
  test('migrates a legacy 0.294.1 origin-suite consumer to public npm, supports dry-run and npm->npm updates, and lets devkit-run read github-releases profile', async () => {
    const workRoot = await tempRoot('consumer-npm-migrate-');
    const consumerRoot = path.join(workRoot, 'consumer');
    const registryRoot = path.join(workRoot, 'registry');
    const stateRoot = path.join(workRoot, 'state');
    await mkdir(path.join(consumerRoot, '.devkit/archives'), { recursive: true });
    await mkdir(stateRoot, { recursive: true });

    const registry = await startLocalNpmRegistry(registryRoot, ['0.296.0', '0.297.0']);
    try {
      const legacyArchiveRel = '.devkit/archives/stitchdevkit-0.294.1.tgz';
      await writeFile(path.join(consumerRoot, legacyArchiveRel), 'legacy-archive-bytes');
      await writeFile(
        path.join(consumerRoot, '.devkit/gate.json'),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            commands: ['bun --version'],
            attestationPath: '.devkit/gate-attestation.json',
          },
          null,
          2,
        )}\n`,
      );
      await writeFile(
        path.join(consumerRoot, '.devkit/dependencies.json'),
        `${JSON.stringify(
          {
            schemaVersion: 6,
            archive: legacyArchiveRel,
            packageFiles: ['package.json'],
            release: { version: '0.294.1' },
          },
          null,
          2,
        )}\n`,
      );
      await writeFile(
        path.join(consumerRoot, 'package.json'),
        `${JSON.stringify(
          {
            name: 'example-consumer',
            private: true,
            devDependencies: {
              [DEVKIT_PACKAGE_NAME]: `file:${legacyArchiveRel}`,
            },
          },
          null,
          2,
        )}\n`,
      );

      const missingOrigin = async (): Promise<{
        status: 'missing';
        profilePath: string;
      }> => ({
        status: 'missing',
        profilePath: path.join(workRoot, 'missing-origin-profile.json'),
      });
      const commonInput = {
        readOriginProfile: missingOrigin,
        readProfile: async () => makeGithubHostProfile(stateRoot),
        readGithubHead: async () => ({
          repository: 'example/stitchdevkit',
          tagName: 'v0.296.0',
          version: '0.296.0',
          archiveName: 'stitchdevkit-0.296.0.tgz',
          archiveSha256: 'a'.repeat(64),
          archiveUrl: new URL('https://example.invalid/stitchdevkit-0.296.0.tgz'),
          archiveBytes: 100,
          metadataBytes: 100,
        }),
        npmRegistry: registry.url,
      };

      const preview = await runConsumerUpdate({
        ...commonInput,
        request: { root: consumerRoot, check: true },
      });
      expect(preview.status).toBe('dry-run');
      expect(preview.npmRelease?.version).toBe('0.296.0');
      expect(preview.detail).toContain('migrate 0.294.1 (origin-suite) -> public npm');
      expect(
        await Bun.file(path.join(consumerRoot, '.devkit/dependencies.json')).exists(),
      ).toBe(true);

      const migrated = await runConsumerUpdate({
        ...commonInput,
        request: { root: consumerRoot },
      });
      expect({ status: migrated.status, detail: migrated.detail }).toMatchObject({
        status: 'applied',
      });
      expect(migrated.exitCode).toBe(0);
      expect(migrated.npmRelease?.version).toBe('0.296.0');
      expect(migrated.npmRelease?.integrity).toStartWith('sha512-');
      expect(
        await Bun.file(path.join(consumerRoot, '.devkit/dependencies.json')).exists(),
      ).toBe(false);
      expect(await Bun.file(path.join(consumerRoot, legacyArchiveRel)).exists()).toBe(
        false,
      );
      const updatedPkg = JSON.parse(
        await readFile(path.join(consumerRoot, 'package.json'), 'utf8'),
      );
      expect(updatedPkg.devDependencies[DEVKIT_PACKAGE_NAME]).toBe('0.296.0');

      const upgraded = await runConsumerUpdate({
        ...commonInput,
        request: { root: consumerRoot, version: '0.297.0' },
      });
      expect(upgraded.status).toBe('applied');
      expect(upgraded.npmRelease?.version).toBe('0.297.0');
      expect(presentConsumerUpdate(upgraded)).toContain('applied · 0.297.0');

      // State root forwarding: readGithubHead receives hostProfile.stateRoot for key-ring floor enforcement.
      let receivedStateRoot: string | undefined;
      const previewLatest = await runConsumerUpdate({
        ...commonInput,
        readGithubHead: async (headInput) => {
          receivedStateRoot = headInput.stateRoot;
          return {
            repository: 'max-listov/stitchdevkit',
            tagName: 'v0.297.0',
            version: '0.297.0',
            archiveName: 'stitchdevkit-0.297.0.tgz',
            archiveSha256: 'a'.repeat(64),
            archiveUrl: new URL('https://example.invalid/stitchdevkit-0.297.0.tgz'),
            archiveBytes: 10,
            metadataBytes: 10,
          };
        },
        request: { root: consumerRoot, check: true },
      });
      expect(previewLatest.status).toBe('dry-run');
      expect(receivedStateRoot).toBe(stateRoot);

      const downgrade = await runConsumerUpdate({
        ...commonInput,
        request: { root: consumerRoot, version: '0.296.0' },
      });
      expect(downgrade.status).toBe('failed');
      expect(downgrade.detail).toContain('downgrade-refused');

      // Profile forward compatibility: devkit-run policy & queue readers read profileFile with github-releases & future kinds.
      const policyDir = path.join(workRoot, 'node-policy');
      await mkdir(policyDir, { recursive: true });
      const profileFile = path.join(policyDir, 'apps-profile.json');
      await writeFile(
        path.join(policyDir, 'run-envelope.json'),
        JSON.stringify({
          schema: 'node-run-envelope/v2',
          policy: {
            budget: {
              memoryMb: 1024,
              cpuPercent: 200,
              scratchMb: 512,
            },
            concurrentRuns: 1,
          },
        }),
      );
      await writeFile(
        path.join(policyDir, 'run-queue-policy.json'),
        JSON.stringify({
          schema: 'node-run-queue/v1',
          concurrentRuns: 1,
        }),
      );
      await writeFile(profileFile, JSON.stringify(makeGithubHostProfile(stateRoot)));
      expect(await readNodeProfileStateRoot(profileFile, 'run-envelope-unreadable')).toBe(
        stateRoot,
      );
      expect((await readNodeRunPolicy(profileFile))?.stateRoot).toBe(stateRoot);
      expect((await readNodeRunQueuePolicy({ profileFile }))?.stateRoot).toBe(stateRoot);
      await writeFile(
        profileFile,
        JSON.stringify({
          ...makeGithubHostProfile(stateRoot),
          surfaceUpdateSource: { kind: 'future-cdn', endpoint: 'https://cdn.example' },
        }),
      );
      expect((await readNodeRunPolicy(profileFile))?.stateRoot).toBe(stateRoot);
      expect((await readNodeRunQueuePolicy({ profileFile }))?.stateRoot).toBe(stateRoot);
    } finally {
      registry.close();
    }
  });

  test('rolls back manifests, bun.lock, node_modules, receipt and archive when bun install fails', async () => {
    const workRoot = await tempRoot('consumer-npm-rollback-');
    const consumerRoot = path.join(workRoot, 'consumer');
    const stateRoot = path.join(workRoot, 'state');
    const registryRoot = path.join(workRoot, 'registry');
    await mkdir(path.join(consumerRoot, '.devkit/archives'), { recursive: true });
    await mkdir(path.join(consumerRoot, 'node_modules/sentinel-pkg'), {
      recursive: true,
    });
    await mkdir(stateRoot, { recursive: true });

    const registry = await startLocalNpmRegistry(registryRoot, ['0.296.0']);
    try {
      const legacyArchiveRel = '.devkit/archives/stitchdevkit-0.294.1.tgz';
      await writeFile(path.join(consumerRoot, legacyArchiveRel), 'legacy-bytes');
      await writeFile(
        path.join(consumerRoot, 'node_modules/sentinel-pkg/index.js'),
        'export const kept = true;\n',
      );
      const receiptText = `${JSON.stringify(
        {
          schemaVersion: 6,
          archive: legacyArchiveRel,
          packageFiles: ['package.json'],
          release: { version: '0.294.1' },
        },
        null,
        2,
      )}\n`;
      const packageText = `${JSON.stringify(
        {
          name: 'example-rollback',
          private: true,
          devDependencies: {
            [DEVKIT_PACKAGE_NAME]: `file:${legacyArchiveRel}`,
          },
        },
        null,
        2,
      )}\n`;
      await writeFile(
        path.join(consumerRoot, '.devkit/gate.json'),
        JSON.stringify({
          schemaVersion: 1,
          commands: ['bun --version'],
          attestationPath: '.devkit/gate-attestation.json',
        }),
      );
      await writeFile(path.join(consumerRoot, '.devkit/dependencies.json'), receiptText);
      await writeFile(path.join(consumerRoot, 'package.json'), packageText);

      // 1. Rollback without bun.lock restores moved-aside node_modules, manifests, receipt, and archive.
      const failed = await runConsumerUpdate({
        request: { root: consumerRoot, version: '0.299.0' },
        readOriginProfile: async () => ({
          status: 'missing',
          profilePath: path.join(workRoot, 'missing-origin.json'),
        }),
        readProfile: async () => makeGithubHostProfile(stateRoot),
        npmRegistry: registry.url,
      });
      expect(failed.status).toBe('failed');
      expect(await readFile(path.join(consumerRoot, 'package.json'), 'utf8')).toBe(
        packageText,
      );
      expect(
        await readFile(path.join(consumerRoot, '.devkit/dependencies.json'), 'utf8'),
      ).toBe(receiptText);
      expect(await readFile(path.join(consumerRoot, legacyArchiveRel), 'utf8')).toBe(
        'legacy-bytes',
      );
      expect(
        await readFile(
          path.join(consumerRoot, 'node_modules/sentinel-pkg/index.js'),
          'utf8',
        ),
      ).toContain('kept = true');

      // 2. Rollback with existing bun.lock restores the exact original bun.lock content.
      const migrated = await runConsumerUpdate({
        request: { root: consumerRoot, version: '0.296.0' },
        readOriginProfile: async () => ({
          status: 'missing',
          profilePath: path.join(workRoot, 'missing-origin.json'),
        }),
        readProfile: async () => makeGithubHostProfile(stateRoot),
        npmRegistry: registry.url,
      });
      expect(migrated.status).toBe('applied');
      const lockBefore = await readFile(path.join(consumerRoot, 'bun.lock'), 'utf8');
      const pkgBefore = await readFile(path.join(consumerRoot, 'package.json'), 'utf8');
      const failedUpgrade = await runConsumerUpdate({
        request: { root: consumerRoot, version: '0.299.0' },
        readOriginProfile: async () => ({
          status: 'missing',
          profilePath: path.join(workRoot, 'missing-origin.json'),
        }),
        readProfile: async () => makeGithubHostProfile(stateRoot),
        npmRegistry: registry.url,
      });
      expect(failedUpgrade.status).toBe('failed');
      expect(await readFile(path.join(consumerRoot, 'bun.lock'), 'utf8')).toBe(
        lockBefore,
      );
      expect(await readFile(path.join(consumerRoot, 'package.json'), 'utf8')).toBe(
        pkgBefore,
      );
    } finally {
      registry.close();
    }
  });

  test('detects stale references to retired archive (exit 3), refuses unowned archive files, and routes explicit --issuer to signed origin', async () => {
    const workRoot = await tempRoot('consumer-npm-stale-and-unowned-');
    const consumerRoot = path.join(workRoot, 'consumer');
    const stateRoot = path.join(workRoot, 'state');
    const registryRoot = path.join(workRoot, 'registry');
    await mkdir(path.join(consumerRoot, '.devkit/archives'), { recursive: true });
    await mkdir(stateRoot, { recursive: true });

    const registry = await startLocalNpmRegistry(registryRoot, ['0.296.0']);
    try {
      const legacyArchiveRel = '.devkit/archives/stitchdevkit-0.294.1.tgz';
      await writeFile(path.join(consumerRoot, legacyArchiveRel), 'legacy-bytes');
      await writeFile(
        path.join(consumerRoot, '.devkit/archives/unowned-extra.tgz'),
        'extra',
      );
      await writeFile(
        path.join(consumerRoot, '.devkit/gate.json'),
        JSON.stringify({
          schemaVersion: 1,
          commands: ['bun --version'],
          attestationPath: '.devkit/gate-attestation.json',
        }),
      );
      await writeFile(
        path.join(consumerRoot, '.devkit/dependencies.json'),
        JSON.stringify({
          schemaVersion: 6,
          archive: legacyArchiveRel,
          packageFiles: ['package.json'],
          release: { version: '0.294.1' },
        }),
      );
      await writeFile(
        path.join(consumerRoot, 'package.json'),
        JSON.stringify({
          name: 'example-stale-ref',
          private: true,
          devDependencies: {
            [DEVKIT_PACKAGE_NAME]: `file:${legacyArchiveRel}`,
          },
        }),
      );
      await writeFile(
        path.join(consumerRoot, 'README.md'),
        `Install archive: ${legacyArchiveRel}\n`,
      );

      // Unowned archive file is refused before migration.
      const unowned = await runConsumerUpdate({
        request: { root: consumerRoot, version: '0.296.0' },
        readOriginProfile: async () => ({
          status: 'missing',
          profilePath: path.join(workRoot, 'missing-origin.json'),
        }),
        readProfile: async () => makeGithubHostProfile(stateRoot),
        npmRegistry: registry.url,
      });
      expect(unowned.status).toBe('failed');
      expect(unowned.detail).toContain('consumer-update-unowned-archives');

      // Remove unowned file -> migration succeeds with applied-action-required (exit 3) due to README reference.
      await Bun.file(
        path.join(consumerRoot, '.devkit/archives/unowned-extra.tgz'),
      ).delete();
      const stale = await runConsumerUpdate({
        request: { root: consumerRoot, version: '0.296.0' },
        readOriginProfile: async () => ({
          status: 'missing',
          profilePath: path.join(workRoot, 'missing-origin.json'),
        }),
        readProfile: async () => makeGithubHostProfile(stateRoot),
        npmRegistry: registry.url,
      });
      expect(stale.status).toBe('applied-action-required');
      expect(stale.exitCode).toBe(ACTION_REQUIRED_EXIT);
      expect(stale.detail).toContain('README.md');

      // Explicit --issuer bypasses public npm branch and routes to signed-origin path.
      let originReadCalled = false;
      const withIssuer = await runConsumerUpdate({
        request: { root: consumerRoot, issuer: 'explicit-issuer-node', check: true },
        readOriginProfile: async () => {
          originReadCalled = true;
          return {
            status: 'missing',
            profilePath: path.join(workRoot, 'missing-origin.json'),
          };
        },
        readProfile: async () => makeGithubHostProfile(stateRoot),
      });
      expect(originReadCalled).toBe(false);
      expect(withIssuer.status).toBe('failed');
    } finally {
      registry.close();
    }
  });

  test('fails closed on corrupt origin-profile, names setup commands when unconfigured, and requires gate declaration', async () => {
    const workRoot = await tempRoot('consumer-npm-refusals-');
    const consumerRoot = path.join(workRoot, 'consumer');
    const stateRoot = path.join(workRoot, 'state');
    await mkdir(consumerRoot, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    await writeFile(
      path.join(consumerRoot, 'package.json'),
      JSON.stringify({ name: 'example-unconfigured', private: true }),
    );

    const corruptOrigin = await runConsumerUpdate({
      request: { root: consumerRoot },
      readOriginProfile: async () => ({
        status: 'corrupt',
        profilePath: path.join(workRoot, 'origin-profile.json'),
        detail: 'trusted public key is missing',
      }),
      readProfile: async () => makeGithubHostProfile(stateRoot),
    });
    expect(corruptOrigin.status).toBe('failed');
    expect(corruptOrigin.detail).toContain('consumer-update-origin-profile-corrupt');

    const unconfigured = await runConsumerUpdate({
      request: { root: consumerRoot },
      readOriginProfile: async () => ({
        status: 'missing',
        profilePath: path.join(workRoot, 'origin-profile.json'),
      }),
      readProfile: async () => ({
        schema: 'host-apps-profile/v1',
        mode: 'pm2',
        nodeId: 'test-node',
        environment: 'development',
        stateRoot,
      }),
    });
    expect(unconfigured.status).toBe('failed');
    expect(unconfigured.detail).toContain('devkit source --github-releases');

    const noGate = await runConsumerUpdate({
      request: { root: consumerRoot, version: '0.297.0' },
      readOriginProfile: async () => ({
        status: 'missing',
        profilePath: path.join(workRoot, 'missing-origin.json'),
      }),
      readProfile: async () => makeGithubHostProfile(stateRoot),
    });
    expect(noGate.status).toBe('adoption-required');
  });

  test('rolls back node_modules offline even when bun.lock exists and registry is unreachable, and uses CONSUMER_UPDATE_LOCK_FILE', async () => {
    const workRoot = await tempRoot('consumer-npm-offline-rollback-');
    const consumerRoot = path.join(workRoot, 'consumer');
    const stateRoot = path.join(workRoot, 'state');
    const registryRoot = path.join(workRoot, 'registry');
    await mkdir(path.join(consumerRoot, '.devkit'), { recursive: true });
    await mkdir(stateRoot, { recursive: true });

    await writeFile(
      path.join(consumerRoot, '.devkit/gate.json'),
      JSON.stringify({
        schemaVersion: 1,
        commands: ['bun --version'],
        attestationPath: '.devkit/gate-attestation.json',
      }),
    );
    await writeFile(
      path.join(consumerRoot, 'package.json'),
      `${JSON.stringify(
        {
          name: 'example-offline-rollback',
          private: true,
          devDependencies: {
            [DEVKIT_PACKAGE_NAME]: '0.296.0',
          },
        },
        null,
        2,
      )}\n`,
    );

    const registry = await startLocalNpmRegistry(registryRoot, ['0.296.0', '0.297.0']);
    let lockHeldAtCanonicalPath = false;
    try {
      const missingOrigin = async (): Promise<{
        status: 'missing';
        profilePath: string;
      }> => ({
        status: 'missing',
        profilePath: path.join(workRoot, 'missing-origin.json'),
      });

      const initial = await runConsumerUpdate({
        request: { root: consumerRoot },
        readOriginProfile: missingOrigin,
        readProfile: async () => makeGithubHostProfile(stateRoot),
        readGithubHead: async () => {
          lockHeldAtCanonicalPath = await Bun.file(
            path.join(consumerRoot, CONSUMER_UPDATE_LOCK_FILE),
          ).exists();
          return {
            repository: 'example/stitchdevkit',
            tagName: 'v0.296.0',
            version: '0.296.0',
            archiveName: 'stitchdevkit-0.296.0.tgz',
            archiveSha256: 'a'.repeat(64),
            archiveUrl: new URL('https://example.invalid/stitchdevkit-0.296.0.tgz'),
            archiveBytes: 100,
            metadataBytes: 100,
          };
        },
        npmRegistry: registry.url,
      });
      expect(initial.status).toBe('applied');
      expect(lockHeldAtCanonicalPath).toBe(true);

      /* Positive control: upgrading from 0.296.0 -> 0.297.0 with bun.lock + node_modules succeeds cleanly. */
      const upgraded = await runConsumerUpdate({
        request: { root: consumerRoot, version: '0.297.0' },
        readOriginProfile: missingOrigin,
        readProfile: async () => makeGithubHostProfile(stateRoot),
        npmRegistry: registry.url,
      });
      expect(upgraded.status).toBe('applied');
      expect(upgraded.npmRelease?.version).toBe('0.297.0');
      const devkitEntriesAfterUpgrade = await readdir(path.join(consumerRoot, '.devkit'));
      expect(
        devkitEntriesAfterUpgrade.filter((name) =>
          name.startsWith('.npm-update-backup-'),
        ),
      ).toEqual([]);

      /* Plant a sentinel inside node_modules, capture exact bun.lock/package.json, then shut down the registry. */
      await mkdir(path.join(consumerRoot, 'node_modules/offline-sentinel'), {
        recursive: true,
      });
      await writeFile(
        path.join(consumerRoot, 'node_modules/offline-sentinel/index.js'),
        'export const offlineRestored = true;\n',
      );
      const lockBefore = await readFile(path.join(consumerRoot, 'bun.lock'), 'utf8');
      const pkgBefore = await readFile(path.join(consumerRoot, 'package.json'), 'utf8');
      const installedBefore = await readFile(
        path.join(consumerRoot, 'node_modules', DEVKIT_PACKAGE_NAME, 'package.json'),
        'utf8',
      );

      /* Shut down registry so neither install nor rollback can reach any network endpoint. */
      registry.close();

      /* Negative control: failing install with bun.lock present rolls back node_modules completely offline. */
      const failedOffline = await runConsumerUpdate({
        request: { root: consumerRoot, version: '0.299.0' },
        readOriginProfile: missingOrigin,
        readProfile: async () => makeGithubHostProfile(stateRoot),
        npmRegistry: registry.url,
      });
      expect(failedOffline.status).toBe('failed');
      expect(failedOffline.detail).not.toContain('consumer-update-npm-rollback-failed');
      expect(await readFile(path.join(consumerRoot, 'bun.lock'), 'utf8')).toBe(
        lockBefore,
      );
      expect(await readFile(path.join(consumerRoot, 'package.json'), 'utf8')).toBe(
        pkgBefore,
      );
      expect(
        await readFile(
          path.join(consumerRoot, 'node_modules', DEVKIT_PACKAGE_NAME, 'package.json'),
          'utf8',
        ),
      ).toBe(installedBefore);
      expect(
        await readFile(
          path.join(consumerRoot, 'node_modules/offline-sentinel/index.js'),
          'utf8',
        ),
      ).toContain('offlineRestored = true');
    } finally {
      registry.close();
    }
  });

  test('does not route by injected test seams: only explicit request.issuer bypasses origin-profile/public-npm routing', async () => {
    const workRoot = await tempRoot('consumer-npm-routing-no-seams-');
    const consumerRoot = path.join(workRoot, 'consumer');
    const stateRoot = path.join(workRoot, 'state');
    await mkdir(path.join(consumerRoot, '.devkit'), { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    await writeFile(
      path.join(consumerRoot, '.devkit/gate.json'),
      JSON.stringify({
        schemaVersion: 1,
        commands: ['bun --version'],
        attestationPath: '.devkit/gate-attestation.json',
      }),
    );
    await writeFile(
      path.join(consumerRoot, 'package.json'),
      JSON.stringify({
        name: 'example-routing-seams',
        private: true,
        devDependencies: { [DEVKIT_PACKAGE_NAME]: '0.296.0' },
      }),
    );

    /* Negative control: injecting prepare/createLaunch/readOriginIssuer seams without request.issuer still routes to public npm. */
    let originProfileReads = 0;
    let seamInvoked = false;
    const routedToNpm = await runConsumerUpdate({
      request: { root: consumerRoot, check: true },
      readOriginProfile: async () => {
        originProfileReads += 1;
        return {
          status: 'missing',
          profilePath: path.join(workRoot, 'missing-origin.json'),
        };
      },
      readProfile: async () => makeGithubHostProfile(stateRoot),
      readGithubHead: async () => ({
        repository: 'example/stitchdevkit',
        tagName: 'v0.297.0',
        version: '0.297.0',
        archiveName: 'stitchdevkit-0.297.0.tgz',
        archiveSha256: 'a'.repeat(64),
        archiveUrl: new URL('https://example.invalid/stitchdevkit-0.297.0.tgz'),
        archiveBytes: 100,
        metadataBytes: 100,
      }),
      prepare: async () => {
        seamInvoked = true;
        throw new Error('signed-origin prepare seam must not be routed by seam presence');
      },
      createLaunch: async () => {
        seamInvoked = true;
        throw new Error(
          'signed-origin createLaunch seam must not be routed by seam presence',
        );
      },
      readOriginIssuer: async () => {
        seamInvoked = true;
        return null;
      },
    });
    expect(originProfileReads).toBe(1);
    expect(seamInvoked).toBe(false);
    expect(routedToNpm.status).toBe('dry-run');
    expect(routedToNpm.npmRelease?.version).toBe('0.297.0');

    /* Positive control: explicit request.issuer routes to signed-origin without consulting readOriginProfile. */
    let profileReadsWithIssuer = 0;
    let prepareCalledWithIssuer = false;
    const routedToOrigin = await runConsumerUpdate({
      request: { root: consumerRoot, issuer: 'explicit-issuer', check: true },
      readOriginProfile: async () => {
        profileReadsWithIssuer += 1;
        return {
          status: 'missing',
          profilePath: path.join(workRoot, 'missing-origin.json'),
        };
      },
      readController: async () => ({
        schema: 'consumer-update-controller/v1',
        executable: process.execPath,
        digest: 'a'.repeat(64),
        version: '0.297.0',
        workerExecutable: process.execPath,
        workerExecutableDigest: 'a'.repeat(64),
      }),
      prepare: async () => {
        prepareCalledWithIssuer = true;
        throw new Error('signed-origin-prepare-reached');
      },
    });
    expect(profileReadsWithIssuer).toBe(0);
    expect(prepareCalledWithIssuer).toBe(true);
    expect(routedToOrigin.status).toBe('failed');
    expect(routedToOrigin.detail).toContain('signed-origin-prepare-reached');
  });
});
