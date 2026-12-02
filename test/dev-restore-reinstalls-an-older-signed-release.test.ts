import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readlink, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hostAppsPlatformPaths } from '../packages/sdk/release/src/host-apps/paths.ts';
import { configureNodeUpdateSource } from '../packages/sdk/release/src/node/update/configuration.ts';
import type { NodeUpdateProof } from '../packages/sdk/release/src/node/update/contract.ts';
import {
  formatDevGenerationName,
  NODE_DEV_BUILD_FILE,
  writeNodeDevBuild,
} from '../packages/sdk/release/src/node/update/dev-build.ts';
import { updateNodeSurface } from '../packages/sdk/release/src/node/update/surface-update.ts';
import { runNodeUpdate } from '../packages/sdk/release/src/node/update/update.ts';
import {
  bindUpdateNode,
  createUpdateNode,
  offerUpdateRelease,
  updateNodeLocation,
} from '../packages/sdk/release/test/fixtures/node-update-origin.ts';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

async function seedDevBuildRecord(input: {
  stateRoot: string;
  baseVersion: string;
  buildHash: string;
  previousReleaseVersion: string | null;
}): Promise<void> {
  await writeNodeDevBuild(input.stateRoot, {
    schema: 'node-dev-delivery/v1',
    buildHash: input.buildHash,
    generationName: formatDevGenerationName(input.baseVersion, input.buildHash),
    baseVersion: input.baseVersion,
    installedAt: '2026-12-01T00:00:00.000Z',
    previousReleaseVersion: input.previousReleaseVersion,
    previousBinarySha256: null,
    holdCreatedByDevDelivery: false,
    sourceLabel: 'working-tree',
  });
}

/**
 * A tree dev build carries the version of the tree, which is ahead of every published release
 * until that version ships. Restoring the signed release therefore installs a release whose version
 * is lower than the dev build's, bounded below by the dev-build record's `previousReleaseVersion`.
 */
async function signedNode(input: {
  active: string;
  offeredVersion?: string;
  devRecord?:
    | { baseVersion: string; buildHash: string; previousReleaseVersion: string | null }
    | { raw: string }
    | { symlinkTarget: string };
}) {
  const offeredVersion = input.offeredVersion ?? '0.296.0';
  const workRoot = await tempRoot('dev-restore-older-signed-');
  const targetRoot = path.join(workRoot, 'target');
  const homeDirectory = path.join(workRoot, 'home');
  const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot, homeDirectory });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await mkdir(paths.stateRoot, { recursive: true });
  await mkdir(homeDirectory, { recursive: true });
  await mkdir(path.join(paths.libraryRoot, input.active), { recursive: true });
  await symlink(input.active, path.join(paths.libraryRoot, 'current'));

  if (input.devRecord !== undefined) {
    const devBuildPath = path.join(paths.stateRoot, NODE_DEV_BUILD_FILE);
    if ('raw' in input.devRecord) {
      await writeFile(devBuildPath, input.devRecord.raw, 'utf8');
    } else if ('symlinkTarget' in input.devRecord) {
      const target = path.join(workRoot, input.devRecord.symlinkTarget);
      await writeFile(target, '{}', 'utf8');
      await symlink(target, devBuildPath);
    } else {
      await seedDevBuildRecord({
        stateRoot: paths.stateRoot,
        ...input.devRecord,
      });
    }
  }

  const keyPair = generateKeyPairSync('ed25519');
  const keyFile = path.join(workRoot, 'release-public.pem');
  await writeFile(
    keyFile,
    String(keyPair.publicKey.export({ type: 'spki', format: 'pem' })),
    'utf8',
  );
  const privateKeyPem = String(
    keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  );
  const archiveBytes = new Uint8Array(Buffer.from(`signed-${offeredVersion}-tarball`));
  const archiveName = `stitchdevkit-${offeredVersion}.tgz`;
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
          tag_name: `v${offeredVersion}`,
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
  await writeFile(
    paths.profileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'owned-restore',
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
  const applied: string[] = [];
  const update = () =>
    runNodeUpdate({
      platform: 'linux',
      targetRoot,
      homeDirectory,
      euid: 0,
      request: { mode: 'apply' },
      verify: async (): Promise<NodeUpdateProof> => ({
        version: offeredVersion,
        planeVersion: offeredVersion,
        resident: 'not-declared',
        available: null,
        inventory: { outcome: 'ok', errors: 0 },
      }),
      previousWriters: { processTable: async () => [] },
      apply: async (applyInput: { version: string }) => {
        applied.push(applyInput.version);
        await mkdir(path.join(paths.libraryRoot, applyInput.version), {
          recursive: true,
        });
        const currentLink = path.join(paths.libraryRoot, 'current');
        await symlink(applyInput.version, `${currentLink}.tmp`);
        await rename(`${currentLink}.tmp`, currentLink);
        return { ok: true, detail: `installed ${applyInput.version}` };
      },
    });
  return { paths, server, applied, update };
}

describe('restoring a tree dev build', () => {
  test('installs the signed release even when the dev build carries a higher version', async () => {
    const buildHash = sha256Hex('tree-build');
    const devSlot = formatDevGenerationName('0.297.0', buildHash);
    const node = await signedNode({
      active: devSlot,
      offeredVersion: '0.296.0',
      devRecord: {
        baseVersion: '0.297.0',
        buildHash,
        previousReleaseVersion: '0.295.0',
      },
    });
    try {
      const result = await node.update();
      expect(result.status).toBe('updated');
      expect(result.detail).toContain(
        'tree dev build 0.297.0 is replaced with signed release',
      );
      expect(node.applied).toEqual(['0.296.0']);
      expect(await readlink(path.join(node.paths.libraryRoot, 'current'))).toBe(
        '0.296.0',
      );
    } finally {
      node.server.stop(true);
    }
  });

  test('still refuses an older signed release over a signed install as origin-behind', async () => {
    const node = await signedNode({ active: '0.297.0', offeredVersion: '0.296.0' });
    try {
      const result = await node.update();
      expect(result.status).toBe('origin-behind');
      expect(node.applied).toEqual([]);
      expect(await readlink(path.join(node.paths.libraryRoot, 'current'))).toBe(
        '0.297.0',
      );
    } finally {
      node.server.stop(true);
    }
  });

  test('accepts a signed release equal to the dev-build previousReleaseVersion floor', async () => {
    const buildHash = sha256Hex('tree-build-floor-equal');
    const devSlot = formatDevGenerationName('0.297.0', buildHash);
    const node = await signedNode({
      active: devSlot,
      offeredVersion: '0.296.0',
      devRecord: {
        baseVersion: '0.297.0',
        buildHash,
        previousReleaseVersion: '0.296.0',
      },
    });
    try {
      const result = await node.update();
      expect(result.status).toBe('updated');
      expect(result.detail).toContain(
        'tree dev build 0.297.0 is replaced with signed release',
      );
      expect(node.applied).toEqual(['0.296.0']);
      expect(await readlink(path.join(node.paths.libraryRoot, 'current'))).toBe(
        '0.296.0',
      );
    } finally {
      node.server.stop(true);
    }
  });

  test('refuses a signed release older than the dev-build previousReleaseVersion floor as origin-behind', async () => {
    const buildHash = sha256Hex('tree-build-older-than-floor');
    const devSlot = formatDevGenerationName('0.297.0', buildHash);
    const node = await signedNode({
      active: devSlot,
      offeredVersion: '0.250.0',
      devRecord: {
        baseVersion: '0.297.0',
        buildHash,
        previousReleaseVersion: '0.296.0',
      },
    });
    try {
      const result = await node.update();
      expect(result.status).toBe('origin-behind');
      expect(result.detail).toContain('0.296.0');
      expect(node.applied).toEqual([]);
      expect(await readlink(path.join(node.paths.libraryRoot, 'current'))).toBe(devSlot);
    } finally {
      node.server.stop(true);
    }
  });

  test('refuses an older signed release when a dev slot is active without a record, while still accepting order >= 0', async () => {
    const devSlot = formatDevGenerationName('0.297.0', sha256Hex('no-record'));
    const olderNode = await signedNode({ active: devSlot, offeredVersion: '0.296.0' });
    try {
      const result = await olderNode.update();
      expect(result.status).toBe('origin-behind');
      expect(olderNode.applied).toEqual([]);
      expect(await readlink(path.join(olderNode.paths.libraryRoot, 'current'))).toBe(
        devSlot,
      );
    } finally {
      olderNode.server.stop(true);
    }

    const equalNode = await signedNode({ active: devSlot, offeredVersion: '0.297.0' });
    try {
      const result = await equalNode.update();
      expect(result.status).toBe('updated');
      expect(equalNode.applied).toEqual(['0.297.0']);
      expect(await readlink(path.join(equalNode.paths.libraryRoot, 'current'))).toBe(
        '0.297.0',
      );
    } finally {
      equalNode.server.stop(true);
    }
  });

  test('fails closed with node-dev-build-invalid when dev-build.json is corrupt or non-regular', async () => {
    const devSlot = formatDevGenerationName('0.297.0', sha256Hex('corrupt-record'));
    for (const scenario of [
      {
        active: '0.297.0',
        offeredVersion: '0.296.0',
        devRecord: { raw: '{corrupt-json' },
      },
      {
        active: devSlot,
        offeredVersion: '0.296.0',
        devRecord: { raw: '{}' },
      },
      {
        active: '0.297.0',
        offeredVersion: '0.298.0',
        devRecord: { symlinkTarget: 'external-dev-build.json' },
      },
    ]) {
      const node = await signedNode(scenario);
      try {
        const result = await node.update();
        expect(result.status).toBe('unavailable');
        expect(result.detail).toContain('node-dev-build-invalid');
        expect(node.applied).toEqual([]);
        expect(await readlink(path.join(node.paths.libraryRoot, 'current'))).toBe(
          scenario.active,
        );
      } finally {
        node.server.stop(true);
      }
    }
  });
});

describe('signed-origin surface update with a tree dev build', () => {
  async function runSurfaceScenario(input: {
    active: string;
    offeredVersion: string;
    devRecord?:
      | { baseVersion: string; buildHash: string; previousReleaseVersion: string | null }
      | { raw: string };
  }) {
    const machine = await createUpdateNode(input.active);
    await offerUpdateRelease({ ...machine, version: input.offeredVersion });
    await bindUpdateNode(machine);
    if (input.devRecord !== undefined) {
      if ('raw' in input.devRecord) {
        await writeFile(
          path.join(machine.stateRoot, NODE_DEV_BUILD_FILE),
          input.devRecord.raw,
          'utf8',
        );
      } else {
        await seedDevBuildRecord({
          stateRoot: machine.stateRoot,
          ...input.devRecord,
        });
      }
    }
    const applied: string[] = [];
    const result = await updateNodeSurface({
      ...updateNodeLocation(machine),
      previousWriters: { processTable: async () => [] },
      verify: async () => ({
        version: input.offeredVersion,
        planeVersion: input.offeredVersion,
        resident: 'not-declared',
        available: null,
        inventory: { outcome: 'ok', errors: 0 },
      }),
      apply: async (applyInput: { version: string }) => {
        applied.push(applyInput.version);
        await mkdir(path.join(machine.libraryRoot, applyInput.version), {
          recursive: true,
        });
        const currentLink = path.join(machine.libraryRoot, 'current');
        await symlink(applyInput.version, `${currentLink}.tmp`);
        await rename(`${currentLink}.tmp`, currentLink);
        return { ok: true, detail: `installed ${applyInput.version}` };
      },
    });
    return { machine, applied, result };
  }

  test('enforces the previousReleaseVersion floor and fails closed on corrupt records', async () => {
    const buildHash = sha256Hex('surface-dev-build');
    const devSlot = formatDevGenerationName('0.297.0', buildHash);

    const floorEqual = await runSurfaceScenario({
      active: devSlot,
      offeredVersion: '0.296.0',
      devRecord: {
        baseVersion: '0.297.0',
        buildHash,
        previousReleaseVersion: '0.296.0',
      },
    });
    expect(floorEqual.result.status).toBe('updated');
    expect(floorEqual.result.detail).toContain(
      'tree dev build 0.297.0 is replaced with signed release 0.296.0',
    );
    expect(floorEqual.applied).toEqual(['0.296.0']);

    const belowFloor = await runSurfaceScenario({
      active: devSlot,
      offeredVersion: '0.250.0',
      devRecord: {
        baseVersion: '0.297.0',
        buildHash,
        previousReleaseVersion: '0.296.0',
      },
    });
    expect(belowFloor.result.status).toBe('origin-behind');
    expect(belowFloor.applied).toEqual([]);

    const noRecordOlder = await runSurfaceScenario({
      active: devSlot,
      offeredVersion: '0.296.0',
    });
    expect(noRecordOlder.result.status).toBe('origin-behind');
    expect(noRecordOlder.applied).toEqual([]);

    const corruptOnSigned = await runSurfaceScenario({
      active: '0.297.0',
      offeredVersion: '0.296.0',
      devRecord: { raw: '{bad-json' },
    });
    expect(corruptOnSigned.result.status).toBe('unavailable');
    expect(corruptOnSigned.result.detail).toContain('node-dev-build-invalid');
    expect(corruptOnSigned.applied).toEqual([]);
  });
});
