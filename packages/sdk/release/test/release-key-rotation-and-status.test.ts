import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import {
  ambientEnvironmentWith,
  commandText,
  runFiniteCommand,
} from '../../src/index.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { configureNodeUpdateSource } from '../src/node/update/configuration.ts';
import {
  type NodeUpdateProof,
  NodeUpdateSourceSchema,
} from '../src/node/update/contract.ts';
import { NODE_DEV_BUILD_FILE } from '../src/node/update/dev-build.ts';
import { NodeUpdateRefusal } from '../src/node/update/refusal.ts';
import {
  inspectReleaseKeyRingStatus,
  RELEASE_KEY_RING_FLOOR_FILE,
  RELEASE_KEYS_FILE,
  RELEASE_KEYS_SIG_FILE,
  type ReleaseKeyRing,
  readReleaseKeyRingFloor,
  selectVerifiedReleaseSigningKey,
  signReleaseKeyRing,
  verifySignedReleaseKeyRing,
  writeReleaseKeyRingFloor,
} from '../src/node/update/release-key-ring.ts';
import {
  type GithubReleasesNodeUpdateSource,
  readGithubReleaseHead,
} from '../src/node/update/source-github-releases.ts';
import { readNodeUpdateStatus } from '../src/node/update/status.ts';
import { renderNodeUpdateStatus } from '../src/node/update/status-presentation.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';

const tempRoot = temporaryRoots();
const REPO_ROOT = path.resolve(import.meta.dir, '../../../..');
const INSTALL_SH = path.join(REPO_ROOT, 'contrib/install.sh');

function makeEd25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: String(publicKey.export({ type: 'spki', format: 'pem' })),
    privateKeyPem: String(privateKey.export({ type: 'pkcs8', format: 'pem' })),
  };
}

interface MockReleaseServerState {
  version: string;
  archiveBytes: Uint8Array;
  sumsText: string;
  sumsSig: Uint8Array;
  ringText?: string;
  ringSig?: Uint8Array;
}

function startReleaseServer(getState: () => MockReleaseServerState) {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request): Response {
      const state = getState();
      const url = new URL(request.url);
      const base = url.origin;
      const archiveName = `stitchdevkit-${state.version}.tgz`;
      if (url.pathname === '/repos/example/stitchdevkit/releases/latest') {
        const assets = [
          {
            name: archiveName,
            browser_download_url: `${base}/assets/${archiveName}`,
            size: state.archiveBytes.byteLength,
          },
          {
            name: 'SHA256SUMS',
            browser_download_url: `${base}/assets/SHA256SUMS`,
            size: Buffer.byteLength(state.sumsText),
          },
          {
            name: 'SHA256SUMS.sig',
            browser_download_url: `${base}/assets/SHA256SUMS.sig`,
            size: state.sumsSig.byteLength,
          },
          ...(state.ringText !== undefined
            ? [
                {
                  name: RELEASE_KEYS_FILE,
                  browser_download_url: `${base}/assets/${RELEASE_KEYS_FILE}`,
                  size: Buffer.byteLength(state.ringText),
                },
              ]
            : []),
          ...(state.ringSig !== undefined
            ? [
                {
                  name: RELEASE_KEYS_SIG_FILE,
                  browser_download_url: `${base}/assets/${RELEASE_KEYS_SIG_FILE}`,
                  size: state.ringSig.byteLength,
                },
              ]
            : []),
        ];
        return Response.json({ tag_name: `v${state.version}`, assets });
      }
      if (url.pathname === `/assets/${archiveName}`) {
        return new Response(Buffer.from(state.archiveBytes));
      }
      if (url.pathname === '/assets/SHA256SUMS') {
        return new Response(state.sumsText);
      }
      if (url.pathname === '/assets/SHA256SUMS.sig') {
        return new Response(Buffer.from(state.sumsSig));
      }
      if (
        url.pathname === `/assets/${RELEASE_KEYS_FILE}` &&
        state.ringText !== undefined
      ) {
        return new Response(state.ringText);
      }
      if (
        url.pathname === `/assets/${RELEASE_KEYS_SIG_FILE}` &&
        state.ringSig !== undefined
      ) {
        return new Response(Buffer.from(state.ringSig));
      }
      return new Response('not found', { status: 404 });
    },
  });
  return {
    apiBaseUrl: `http://127.0.0.1:${server.port}`,
    close: () => server.stop(true),
  };
}

function buildRelease(input: {
  version: string;
  signingPrivateKeyPem: string;
  ring?: { ringText: string; signatureBytes: Uint8Array };
}): MockReleaseServerState {
  const archiveBytes = new TextEncoder().encode(`tarball-${input.version}`);
  const archiveName = `stitchdevkit-${input.version}.tgz`;
  const sumsText = `${sha256Hex(archiveBytes)}  ${archiveName}\n`;
  const sumsSig = new Uint8Array(
    sign(null, Buffer.from(sumsText, 'utf8'), input.signingPrivateKeyPem),
  );
  return {
    version: input.version,
    archiveBytes,
    sumsText,
    sumsSig,
    ...(input.ring
      ? { ringText: input.ring.ringText, ringSig: input.ring.signatureBytes }
      : {}),
  };
}

async function expectRefusalQualifier(
  promise: Promise<unknown>,
  expectedQualifier: string,
): Promise<void> {
  try {
    await promise;
    throw new Error(`expected refusal ${expectedQualifier}, but call succeeded`);
  } catch (error) {
    if (!(error instanceof NodeUpdateRefusal)) throw error;
    expect(error.code).toBe('source-verification');
    expect(error.externalDetail()).toContain(expectedQualifier);
  }
}

describe('offline release key rotation and node status reporting', () => {
  test('verifies key rotation A -> B, enforces expiry/revocation/tamper/rollback/latching, and reports keyRing in devkit status', async () => {
    const workRoot = await tempRoot('key-rotation-');
    const stateRoot = path.join(workRoot, 'state');
    await mkdir(stateRoot, { recursive: true });

    const rootKey = makeEd25519Pair();
    const keyA = makeEd25519Pair();
    const keyB = makeEd25519Pair();
    const rootPubFile = path.join(workRoot, 'root-public.pem');
    await writeFile(rootPubFile, rootKey.publicKeyPem, 'utf8');

    // Schema enforces mutual exclusion of publicKeyFile and rootPublicKeyFile.
    expect(
      NodeUpdateSourceSchema.safeParse({
        kind: 'github-releases',
        repository: 'example/stitchdevkit',
        publicKeyFile: rootPubFile,
        rootPublicKeyFile: rootPubFile,
      }).success,
    ).toBe(false);

    const ringV1: ReleaseKeyRing = {
      schema: 'stitch-release-keys/v1',
      tool: 'stitchdevkit',
      repository: 'example/stitchdevkit',
      version: 1,
      issuedAt: '2026-01-01T00:00:00Z',
      expiresAt: '2027-01-01T00:00:00Z',
      keys: [
        {
          keyId: 'release-key-a',
          publicKeyPem: keyA.publicKeyPem,
          notBefore: '2026-01-01T00:00:00Z',
          notAfter: '2026-06-01T00:00:00Z',
          status: 'active',
        },
      ],
      revokedKeyIds: [],
    };
    const signedV1 = signReleaseKeyRing({
      ring: ringV1,
      rootPrivateKeyPem: rootKey.privateKeyPem,
    });

    const ringV2: ReleaseKeyRing = {
      schema: 'stitch-release-keys/v1',
      tool: 'stitchdevkit',
      repository: 'example/stitchdevkit',
      version: 2,
      issuedAt: '2026-05-01T00:00:00Z',
      expiresAt: '2028-01-01T00:00:00Z',
      keys: [
        {
          keyId: 'release-key-a',
          publicKeyPem: keyA.publicKeyPem,
          notBefore: '2026-01-01T00:00:00Z',
          notAfter: '2026-06-01T00:00:00Z',
          status: 'revoked',
        },
        {
          keyId: 'release-key-b',
          publicKeyPem: keyB.publicKeyPem,
          notBefore: '2026-05-01T00:00:00Z',
          notAfter: '2027-12-01T00:00:00Z',
          status: 'active',
        },
      ],
      revokedKeyIds: ['release-key-a'],
    };
    const signedV2 = signReleaseKeyRing({
      ring: ringV2,
      rootPrivateKeyPem: rootKey.privateKeyPem,
    });

    let currentState = buildRelease({
      version: '0.297.0',
      signingPrivateKeyPem: keyA.privateKeyPem,
      ring: signedV1,
    });
    const server = startReleaseServer(() => currentState);
    const source: GithubReleasesNodeUpdateSource = {
      kind: 'github-releases',
      repository: 'example/stitchdevkit',
      rootPublicKeyFile: rootPubFile,
      apiBaseUrl: server.apiBaseUrl,
    };

    try {
      const head1 = await readGithubReleaseHead({
        source,
        stateRoot,
        now: new Date('2026-03-01T00:00:00Z'),
      });
      expect(head1.version).toBe('0.297.0');
      expect(head1.keyRing?.version).toBe(1);
      expect(head1.keyRing?.verifiedKeyId).toBe('release-key-a');

      // Expired signing key A fails with key-expired.
      await expectRefusalQualifier(
        readGithubReleaseHead({
          source,
          stateRoot,
          now: new Date('2026-07-01T00:00:00Z'),
        }),
        'key-expired',
      );

      // Expired key ring fails with key-ring-expired.
      await expectRefusalQualifier(
        readGithubReleaseHead({
          source,
          stateRoot,
          now: new Date('2027-06-01T00:00:00Z'),
        }),
        'key-ring-expired',
      );

      // Rotate to v2 (key B active, key A revoked).
      currentState = buildRelease({
        version: '0.298.0',
        signingPrivateKeyPem: keyB.privateKeyPem,
        ring: signedV2,
      });
      const head2 = await readGithubReleaseHead({
        source,
        stateRoot,
        now: new Date('2026-05-15T00:00:00Z'),
      });
      expect(head2.version).toBe('0.298.0');
      expect(head2.keyRing?.version).toBe(2);
      expect(head2.keyRing?.verifiedKeyId).toBe('release-key-b');

      // Persist floor (simulating apply) and verify status + anti-rollback + downgrade latch.
      if (!head2.keyRing) throw new Error('expected keyRing');
      await writeReleaseKeyRingFloor(stateRoot, {
        schema: 'stitch-release-key-ring-floor/v1',
        repository: head2.repository,
        rootKeyFingerprint: head2.keyRing.rootKeyFingerprint,
        version: head2.keyRing.version,
        ringSha256: head2.keyRing.ringSha256,
        verifiedKeyId: head2.keyRing.verifiedKeyId,
        recordedAt: '2026-05-15T00:00:00Z',
      });

      const keyRingStatus = await inspectReleaseKeyRingStatus(stateRoot);
      expect(keyRingStatus.keyRing?.version).toBe(2);
      expect(keyRingStatus.keyRing?.verifiedKeyId).toBe('release-key-b');

      // Key A signed against v2 ring -> key-revoked.
      currentState = buildRelease({
        version: '0.298.0',
        signingPrivateKeyPem: keyA.privateKeyPem,
        ring: signedV2,
      });
      await expectRefusalQualifier(
        readGithubReleaseHead({
          source,
          stateRoot,
          now: new Date('2026-05-15T00:00:00Z'),
        }),
        'key-revoked',
      );

      // Rollback from v2 floor back to valid signed v1 ring -> key-ring-rollback.
      currentState = buildRelease({
        version: '0.297.0',
        signingPrivateKeyPem: keyA.privateKeyPem,
        ring: signedV1,
      });
      await expectRefusalQualifier(
        readGithubReleaseHead({
          source,
          stateRoot,
          now: new Date('2026-05-15T00:00:00Z'),
        }),
        'key-ring-rollback',
      );

      // Tampered release-keys.json -> invalid-key-ring-signature.
      currentState = {
        ...buildRelease({
          version: '0.298.0',
          signingPrivateKeyPem: keyB.privateKeyPem,
          ring: signedV2,
        }),
        ringText: signedV2.ringText.replace('release-key-b', 'release-key-tampered'),
      };
      await expectRefusalQualifier(
        readGithubReleaseHead({
          source,
          stateRoot,
          now: new Date('2026-05-15T00:00:00Z'),
        }),
        'invalid-key-ring-signature',
      );

      // Stripping release-keys.json after floor latched -> key-ring-downgrade-refused.
      currentState = buildRelease({
        version: '0.299.0',
        signingPrivateKeyPem: keyB.privateKeyPem,
      });
      await expectRefusalQualifier(
        readGithubReleaseHead({
          source,
          stateRoot,
          now: new Date('2026-05-15T00:00:00Z'),
        }),
        'key-ring-downgrade-refused',
      );

      // Corrupt floor fails closed in updater, but devkit status stays non-throwing with keyRingFailure.
      await writeFile(path.join(stateRoot, RELEASE_KEY_RING_FLOOR_FILE), '{broken');
      await expectRefusalQualifier(
        readGithubReleaseHead({
          source,
          stateRoot,
          now: new Date('2026-05-15T00:00:00Z'),
        }),
        'key-ring-floor-unreadable',
      );
      const corruptStatus = await inspectReleaseKeyRingStatus(stateRoot);
      expect(corruptStatus.keyRing).toBeNull();
      expect(corruptStatus.keyRingFailure).toContain('key-ring-floor-unreadable');

      // Symlinked floor also fails closed.
      const fakeTarget = path.join(workRoot, 'fake-floor.json');
      await writeFile(fakeTarget, '{}');
      const symState = path.join(workRoot, 'sym-state');
      await mkdir(symState, { recursive: true });
      await symlink(fakeTarget, path.join(symState, RELEASE_KEY_RING_FLOOR_FILE));
      await expectRefusalQualifier(
        readGithubReleaseHead({
          source,
          stateRoot: symState,
          now: new Date('2026-05-15T00:00:00Z'),
        }),
        'key-ring-floor-unreadable',
      );

      // readNodeUpdateStatus exposes keyRing cleanly on an isolated node root.
      const nodeRoot = path.join(workRoot, 'node-root');
      const nodeState = path.join(nodeRoot, 'var/lib/stitchdevkit/apps');
      await mkdir(nodeState, { recursive: true });
      await writeReleaseKeyRingFloor(nodeState, {
        schema: 'stitch-release-key-ring-floor/v1',
        repository: 'example/stitchdevkit',
        rootKeyFingerprint: head2.keyRing.rootKeyFingerprint,
        version: 2,
        ringSha256: head2.keyRing.ringSha256,
        verifiedKeyId: 'release-key-b',
        recordedAt: '2026-05-15T00:00:00Z',
      });
      const status = await readNodeUpdateStatus({
        platform: 'linux',
        targetRoot: nodeRoot,
      });
      expect(status.keyRing).toEqual({
        version: 2,
        verifiedKeyId: 'release-key-b',
        rootKeyFingerprint: head2.keyRing.rootKeyFingerprint,
        recordedAt: '2026-05-15T00:00:00Z',
      });
    } finally {
      server.close();
    }
  });

  test('contrib/install.sh verifies signed release-keys.json rotation and refuses expired, revoked, and tampered key rings', async () => {
    const workRoot = await tempRoot('install-sh-key-ring-');
    const releaseDir = path.join(workRoot, 'release');
    const prefixDir = path.join(workRoot, 'prefix');
    const pkgSrc = path.join(workRoot, 'pkg-src');
    await mkdir(releaseDir, { recursive: true });
    await mkdir(path.join(pkgSrc, 'package/release/src'), { recursive: true });
    await writeFile(
      path.join(pkgSrc, 'package/package.json'),
      JSON.stringify({
        name: 'stitchdevkit',
        version: '0.297.0',
        bin: { devkit: './release/src/devkit-cli.js' },
      }),
    );
    await writeFile(
      path.join(pkgSrc, 'package/release/src/devkit-cli.js'),
      'console.log("0.297.0");\n',
    );
    const tarballName = 'stitchdevkit-0.297.0.tgz';
    const tarResult = await runFiniteCommand({
      argv: ['tar', '-czf', path.join(releaseDir, tarballName), '-C', pkgSrc, 'package'],
      cwd: workRoot,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 * 1024 } },
      timeoutMs: 30_000,
    });
    expect(tarResult.exitCode).toBe(0);

    const rootKey = makeEd25519Pair();
    const keyA = makeEd25519Pair();
    const keyB = makeEd25519Pair();
    const rootPubFile = path.join(workRoot, 'root.pem');
    await writeFile(rootPubFile, rootKey.publicKeyPem, 'utf8');

    const tarballBytes = new Uint8Array(
      await Bun.file(path.join(releaseDir, tarballName)).arrayBuffer(),
    );
    const sumsText = `${sha256Hex(tarballBytes)}  ${tarballName}\n`;
    await writeFile(path.join(releaseDir, 'SHA256SUMS'), sumsText, 'utf8');
    await writeFile(
      path.join(releaseDir, 'SHA256SUMS.sig'),
      sign(null, Buffer.from(sumsText, 'utf8'), keyB.privateKeyPem),
    );

    const ring: ReleaseKeyRing = {
      schema: 'stitch-release-keys/v1',
      tool: 'stitchdevkit',
      repository: 'example/stitchdevkit',
      version: 2,
      issuedAt: '2026-01-01T00:00:00Z',
      expiresAt: '2028-01-01T00:00:00Z',
      keys: [
        {
          keyId: 'key-a',
          publicKeyPem: keyA.publicKeyPem,
          notBefore: '2026-01-01T00:00:00Z',
          notAfter: '2026-06-01T00:00:00Z',
          status: 'revoked',
        },
        {
          keyId: 'key-b',
          publicKeyPem: keyB.publicKeyPem,
          notBefore: '2026-01-01T00:00:00Z',
          notAfter: '2027-06-01T00:00:00Z',
          status: 'active',
        },
      ],
      revokedKeyIds: ['key-a'],
    };
    const signed = signReleaseKeyRing({ ring, rootPrivateKeyPem: rootKey.privateKeyPem });
    await writeFile(path.join(releaseDir, RELEASE_KEYS_FILE), signed.ringText, 'utf8');
    await writeFile(path.join(releaseDir, RELEASE_KEYS_SIG_FILE), signed.signatureBytes);

    const runInstall = (extraArgs: string[], nowIso = '2026-05-01T00:00:00Z') =>
      runFiniteCommand({
        argv: [
          '/bin/sh',
          INSTALL_SH,
          '--dir',
          releaseDir,
          '--prefix',
          prefixDir,
          '--repo',
          'example/stitchdevkit',
          '--no-install-deps',
          '--json',
          ...extraArgs,
        ],
        cwd: workRoot,
        environment: ambientEnvironmentWith({
          HOME: workRoot,
          DEVKIT_KEY_RING_NOW: nowIso,
        }),
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 1024 * 1024 } },
        timeoutMs: 30_000,
      });

    // Valid rotated key B succeeds.
    const ok = await runInstall(['--root-pubkey', rootPubFile]);
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(commandText(ok, 'stdout', { trim: true })).installedVersion).toBe(
      '0.297.0',
    );

    // Mutually exclusive --pubkey and --root-pubkey -> exit 2.
    const conflict = await runInstall([
      '--pubkey',
      rootPubFile,
      '--root-pubkey',
      rootPubFile,
    ]);
    expect(conflict.exitCode).toBe(2);

    // Expired signing key B -> exit 3.
    const expired = await runInstall(
      ['--root-pubkey', rootPubFile],
      '2027-07-01T00:00:00Z',
    );
    expect(expired.exitCode).toBe(3);
    expect(commandText(expired, 'stderr', { trim: false })).toContain('expired');

    // Revoked key A signature -> exit 3.
    await writeFile(
      path.join(releaseDir, 'SHA256SUMS.sig'),
      sign(null, Buffer.from(sumsText, 'utf8'), keyA.privateKeyPem),
    );
    const revoked = await runInstall(['--root-pubkey', rootPubFile]);
    expect(revoked.exitCode).toBe(3);
    expect(commandText(revoked, 'stderr', { trim: false })).toContain('revoked');

    // Tampered release-keys.json -> exit 3.
    await writeFile(
      path.join(releaseDir, RELEASE_KEYS_FILE),
      signed.ringText.replace('key-b', 'key-tampered'),
      'utf8',
    );
    const tampered = await runInstall(['--root-pubkey', rootPubFile]);
    expect(tampered.exitCode).toBe(3);
    expect(commandText(tampered, 'stderr', { trim: false })).toContain(
      'signature verification failed',
    );

    // Non-active key status ("retired") and non-array revokedKeyIds fail closed -> exit 3.
    const retiredRingRaw = JSON.stringify({
      ...ring,
      keys: ring.keys.map((k) => (k.keyId === 'key-b' ? { ...k, status: 'retired' } : k)),
    });
    const retiredSig = sign(
      null,
      Buffer.from(retiredRingRaw, 'utf8'),
      rootKey.privateKeyPem,
    );
    await writeFile(path.join(releaseDir, RELEASE_KEYS_FILE), retiredRingRaw, 'utf8');
    await writeFile(path.join(releaseDir, RELEASE_KEYS_SIG_FILE), retiredSig);
    await writeFile(
      path.join(releaseDir, 'SHA256SUMS.sig'),
      sign(null, Buffer.from(sumsText, 'utf8'), keyB.privateKeyPem),
    );
    const retired = await runInstall(['--root-pubkey', rootPubFile]);
    expect(retired.exitCode).toBe(3);
    expect(commandText(retired, 'stderr', { trim: false })).toContain(
      'invalid key status',
    );

    const badRevokedRaw = JSON.stringify({ ...ring, revokedKeyIds: 'not-an-array' });
    const badRevokedSig = sign(
      null,
      Buffer.from(badRevokedRaw, 'utf8'),
      rootKey.privateKeyPem,
    );
    await writeFile(path.join(releaseDir, RELEASE_KEYS_FILE), badRevokedRaw, 'utf8');
    await writeFile(path.join(releaseDir, RELEASE_KEYS_SIG_FILE), badRevokedSig);
    const badRevoked = await runInstall(['--root-pubkey', rootPubFile]);
    expect(badRevoked.exitCode).toBe(3);
    expect(commandText(badRevoked, 'stderr', { trim: false })).toContain(
      'revokedKeyIds must be an array',
    );

    // Missing bun and node on PATH -> exit 3.
    await writeFile(path.join(releaseDir, RELEASE_KEYS_FILE), signed.ringText, 'utf8');
    await writeFile(path.join(releaseDir, RELEASE_KEYS_SIG_FILE), signed.signatureBytes);
    const noJs = await runFiniteCommand({
      argv: [
        '/bin/sh',
        INSTALL_SH,
        '--dir',
        releaseDir,
        '--prefix',
        prefixDir,
        '--repo',
        'example/stitchdevkit',
        '--root-pubkey',
        rootPubFile,
        '--no-install-deps',
        '--json',
      ],
      cwd: workRoot,
      environment: {
        declared: {
          PATH: '/usr/bin:/bin',
          HOME: workRoot,
          DEVKIT_KEY_RING_NOW: '2026-05-01T00:00:00Z',
        },
      },
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 * 1024 } },
      timeoutMs: 30_000,
    });
    // Only assert exit 3 when neither bun nor node lives in /usr/bin:/bin.
    const hasSystemNode =
      Bun.which('node', { PATH: '/usr/bin:/bin' }) !== null ||
      Bun.which('bun', { PATH: '/usr/bin:/bin' }) !== null;
    if (!hasSystemNode) {
      expect(noJs.exitCode).toBe(3);
      expect(commandText(noJs, 'stderr', { trim: false })).toContain('Bun or Node');
    }
  });

  test('runNodeUpdate writes floor only on apply (never --check) and refuses publicKeyFile downgrade once latched', async () => {
    const workRoot = await tempRoot('gh-update-floor-');
    const targetRoot = path.join(workRoot, 'target');
    const homeDirectory = path.join(workRoot, 'home');
    const paths = hostAppsPlatformPaths({
      platform: 'linux',
      targetRoot,
      homeDirectory,
    });
    const rootKey = makeEd25519Pair();
    const keyA = makeEd25519Pair();
    const rootPubFile = path.join(workRoot, 'root.pem');
    const staticPubFile = path.join(workRoot, 'key-a.pem');
    await writeFile(rootPubFile, rootKey.publicKeyPem, 'utf8');
    await writeFile(staticPubFile, keyA.publicKeyPem, 'utf8');
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await mkdir(paths.stateRoot, { recursive: true });
    await mkdir(homeDirectory, { recursive: true });
    await mkdir(path.join(paths.libraryRoot, '0.296.0'), { recursive: true });
    await symlink('0.296.0', path.join(paths.libraryRoot, 'current'));

    const archiveBytes = new Uint8Array(Buffer.from('fake-release-archive'));
    const sumsText = `${sha256Hex(archiveBytes)}  stitchdevkit-0.297.0.tgz\n`;
    const ring: ReleaseKeyRing = {
      schema: 'stitch-release-keys/v1',
      tool: 'stitchdevkit',
      repository: 'example/stitchdevkit',
      version: 3,
      issuedAt: '2025-01-01T00:00:00Z',
      expiresAt: '2029-01-01T00:00:00Z',
      keys: [
        {
          keyId: 'key-a',
          publicKeyPem: keyA.publicKeyPem,
          notBefore: '2025-01-01T00:00:00Z',
          notAfter: '2028-12-31T00:00:00Z',
          status: 'active',
        },
      ],
      revokedKeyIds: [],
    };
    const signed = signReleaseKeyRing({ ring, rootPrivateKeyPem: rootKey.privateKeyPem });
    const state: MockReleaseServerState = {
      version: '0.297.0',
      archiveBytes,
      sumsText,
      sumsSig: new Uint8Array(
        sign(null, Buffer.from(sumsText, 'utf8'), keyA.privateKeyPem),
      ),
      ringText: signed.ringText,
      ringSig: signed.signatureBytes,
    };
    const server = startReleaseServer(() => state);
    try {
      await writeFile(
        paths.profileFile,
        JSON.stringify({
          schema: 'host-apps-profile/v1',
          mode: 'systemd',
          nodeId: 'test-node',
          environment: 'production',
          stateRoot: paths.stateRoot,
        }),
        'utf8',
      );
      await configureNodeUpdateSource({
        platform: 'linux',
        targetRoot,
        homeDirectory,
        source: {
          kind: 'github-releases',
          repository: 'example/stitchdevkit',
          apiBaseUrl: server.apiBaseUrl,
          rootPublicKeyFile: rootPubFile,
        },
      });
      const proofFor = (version: string) => async (): Promise<NodeUpdateProof> => ({
        version,
        planeVersion: version,
        resident: 'not-declared',
        available: null,
        inventory: { outcome: 'ok', errors: 0 },
      });
      // --check must NOT write floor.
      const checked = await runNodeUpdate({
        platform: 'linux',
        targetRoot,
        homeDirectory,
        euid: 0,
        request: { mode: 'check' },
        verify: proofFor('0.296.0'),
      });
      expect(checked).toMatchObject({ status: 'available' });
      expect(await readReleaseKeyRingFloor(paths.stateRoot)).toBeNull();

      // apply when updating 0.296.0 -> 0.297.0 writes the floor.
      const appliedUpdated = await runNodeUpdate({
        platform: 'linux',
        targetRoot,
        homeDirectory,
        euid: 0,
        request: { mode: 'apply' },
        verify: proofFor('0.297.0'),
        previousWriters: { processTable: async () => [] },
        apply: async () => {
          await mkdir(path.join(paths.libraryRoot, '0.297.0'), { recursive: true });
          await runFiniteCommand({
            argv: ['ln', '-sfn', '0.297.0', path.join(paths.libraryRoot, 'current')],
            cwd: workRoot,
            environment: 'ambient',
            descendants: 'terminate-after-leader',
            output: { capture: { maxBytes: 4096 } },
            timeoutMs: 10_000,
          });
          return { ok: true, detail: 'applied 0.297.0' };
        },
      });
      expect(appliedUpdated).toMatchObject({ status: 'updated' });
      const floorAfterUpdate = await readReleaseKeyRingFloor(paths.stateRoot);
      expect(floorAfterUpdate?.version).toBe(3);
      expect(floorAfterUpdate?.verifiedKeyId).toBe('key-a');

      // apply when already current keeps/latches the floor.
      const appliedCurrent = await runNodeUpdate({
        platform: 'linux',
        targetRoot,
        homeDirectory,
        euid: 0,
        request: { mode: 'apply' },
        verify: proofFor('0.297.0'),
      });
      expect(appliedCurrent).toMatchObject({ status: 'current' });
      const floor = await readReleaseKeyRingFloor(paths.stateRoot);
      expect(floor?.version).toBe(3);
      expect(floor?.verifiedKeyId).toBe('key-a');

      // Once latched, switching to static publicKeyFile is refused even when release-keys.json is present.
      const downgradeErr = await readGithubReleaseHead({
        source: {
          kind: 'github-releases',
          repository: 'example/stitchdevkit',
          apiBaseUrl: server.apiBaseUrl,
          publicKeyFile: staticPubFile,
        },
        stateRoot: paths.stateRoot,
        now: new Date('2026-05-01T00:00:00Z'),
      }).catch((error: unknown) => error);
      expect(downgradeErr).toBeInstanceOf(NodeUpdateRefusal);
      if (downgradeErr instanceof NodeUpdateRefusal) {
        expect(downgradeErr.qualifier).toBe('key-ring-downgrade-refused');
      }

      // Missing rootPublicKeyFile surfaces typed invalid-public-key refusal.
      const missingKeyErr = await readGithubReleaseHead({
        source: {
          kind: 'github-releases',
          repository: 'example/stitchdevkit',
          apiBaseUrl: server.apiBaseUrl,
          rootPublicKeyFile: path.join(workRoot, 'does-not-exist.pem'),
        },
        now: new Date('2026-05-01T00:00:00Z'),
      }).catch((error: unknown) => error);
      expect(missingKeyErr).toBeInstanceOf(NodeUpdateRefusal);
      if (missingKeyErr instanceof NodeUpdateRefusal) {
        expect(missingKeyErr.qualifier).toBe('invalid-public-key');
      }
    } finally {
      server.close();
    }
  });

  test('verifySignedReleaseKeyRing rejects not-yet-valid, repository mismatch, root mismatch, and same-version digest drift', () => {
    const root1 = makeEd25519Pair();
    const root2 = makeEd25519Pair();
    const keyA = makeEd25519Pair();
    const ring: ReleaseKeyRing = {
      schema: 'stitch-release-keys/v1',
      tool: 'stitchdevkit',
      repository: 'example/stitchdevkit',
      version: 2,
      issuedAt: '2026-06-01T00:00:00Z',
      expiresAt: '2028-01-01T00:00:00Z',
      keys: [
        {
          keyId: 'key-a',
          publicKeyPem: keyA.publicKeyPem,
          notBefore: '2026-07-01T00:00:00Z',
          notAfter: '2027-12-31T00:00:00Z',
          status: 'active',
        },
      ],
      revokedKeyIds: [],
    };
    const signed = signReleaseKeyRing({ ring, rootPrivateKeyPem: root1.privateKeyPem });
    const ringBytes = Buffer.from(signed.ringText, 'utf8');

    const expectQualifier = (fn: () => unknown, qualifier: string) => {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(NodeUpdateRefusal);
      if (caught instanceof NodeUpdateRefusal) {
        expect(caught.qualifier).toBe(qualifier);
      }
    };

    expectQualifier(
      () =>
        verifySignedReleaseKeyRing({
          ringBytes,
          signatureBytes: signed.signatureBytes,
          rootPublicKeyPem: root1.publicKeyPem,
          repository: 'example/stitchdevkit',
          now: new Date('2026-05-01T00:00:00Z'),
        }),
      'key-ring-not-yet-valid',
    );
    expectQualifier(
      () =>
        verifySignedReleaseKeyRing({
          ringBytes,
          signatureBytes: signed.signatureBytes,
          rootPublicKeyPem: root1.publicKeyPem,
          repository: 'other/repo',
          now: new Date('2026-08-01T00:00:00Z'),
        }),
      'key-ring-repository-mismatch',
    );
    const validNow = verifySignedReleaseKeyRing({
      ringBytes,
      signatureBytes: signed.signatureBytes,
      rootPublicKeyPem: root1.publicKeyPem,
      repository: 'example/stitchdevkit',
      now: new Date('2026-08-01T00:00:00Z'),
    });
    expectQualifier(
      () =>
        verifySignedReleaseKeyRing({
          ringBytes,
          signatureBytes: signed.signatureBytes,
          rootPublicKeyPem: root1.publicKeyPem,
          repository: 'example/stitchdevkit',
          now: new Date('2026-08-01T00:00:00Z'),
          floor: {
            schema: 'stitch-release-key-ring-floor/v1',
            repository: 'example/stitchdevkit',
            version: 2,
            ringSha256: validNow.ringSha256,
            rootKeyFingerprint: sha256Hex(root2.publicKeyPem),
            verifiedKeyId: 'key-a',
            recordedAt: '2026-08-01T00:00:00Z',
          },
        }),
      'key-ring-root-mismatch',
    );
    expectQualifier(
      () =>
        verifySignedReleaseKeyRing({
          ringBytes,
          signatureBytes: signed.signatureBytes,
          rootPublicKeyPem: root1.publicKeyPem,
          repository: 'example/stitchdevkit',
          now: new Date('2026-08-01T00:00:00Z'),
          floor: {
            schema: 'stitch-release-key-ring-floor/v1',
            repository: 'example/stitchdevkit',
            version: 2,
            ringSha256: 'f'.repeat(64),
            rootKeyFingerprint: validNow.rootKeyFingerprint,
            verifiedKeyId: 'key-a',
            recordedAt: '2026-08-01T00:00:00Z',
          },
        }),
      'key-ring-rollback',
    );
    const sumsBytes = Buffer.from(
      `${'a'.repeat(64)}  stitchdevkit-0.297.0.tgz\n`,
      'utf8',
    );
    const sumsSig = new Uint8Array(sign(null, sumsBytes, keyA.privateKeyPem));
    expectQualifier(
      () =>
        selectVerifiedReleaseSigningKey({
          sumsBytes,
          signatureBytes: sumsSig,
          verifiedRing: validNow,
          now: new Date('2026-06-15T00:00:00Z'),
        }),
      'key-not-yet-valid',
    );
  });

  test('devkit source --github-releases --root-public-key configures profile, refuses conflicting --public-key, and renderNodeUpdateStatus prints keyRing and devBuild', async () => {
    const workRoot = await tempRoot('devkit-source-root-key-');
    const paths = hostAppsPlatformPaths({
      platform: process.platform,
      targetRoot: workRoot,
      homeDirectory: workRoot,
    });
    const rootKey = makeEd25519Pair();
    const rootPubFile = path.join(workRoot, 'root.pem');
    await writeFile(rootPubFile, rootKey.publicKeyPem, 'utf8');
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await writeFile(
      paths.profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-node',
        environment: 'production',
        stateRoot: paths.stateRoot,
      }),
      'utf8',
    );

    const out: string[] = [];
    const err: string[] = [];
    const okCode = await runDevkitCli({
      args: [
        'source',
        '--github-releases',
        'example/stitchdevkit',
        '--root-public-key',
        rootPubFile,
        '--json',
      ],
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      location: {
        platform: process.platform,
        targetRoot: workRoot,
        homeDirectory: workRoot,
      },
    });
    expect(okCode).toBe(0);
    expect(err.join('')).toBe('');
    expect(JSON.parse(out.join('')).source).toEqual({
      kind: 'github-releases',
      repository: 'example/stitchdevkit',
      rootPublicKeyFile: rootPubFile,
    });

    const badCode = await runDevkitCli({
      args: [
        'source',
        '--github-releases',
        'example/stitchdevkit',
        '--public-key',
        rootPubFile,
        '--root-public-key',
        rootPubFile,
      ],
      stdout: () => {},
      stderr: (text) => err.push(text),
      location: {
        platform: process.platform,
        targetRoot: workRoot,
        homeDirectory: workRoot,
      },
    });
    expect(badCode).not.toBe(0);

    // Exercise scripts/release-key-ring.ts sign + verify CLI.
    const rootPrivFile = path.join(workRoot, 'root.key');
    const ringInputFile = path.join(workRoot, 'ring-input.json');
    const ringOutDir = path.join(workRoot, 'signed-ring');
    await mkdir(ringOutDir, { recursive: true });
    await writeFile(rootPrivFile, rootKey.privateKeyPem, 'utf8');
    const keyA = makeEd25519Pair();
    await writeFile(
      ringInputFile,
      JSON.stringify({
        schema: 'stitch-release-keys/v1',
        tool: 'stitchdevkit',
        repository: 'example/stitchdevkit',
        version: 1,
        issuedAt: '2025-01-01T00:00:00Z',
        expiresAt: '2029-01-01T00:00:00Z',
        keys: [
          {
            keyId: 'key-a',
            publicKeyPem: keyA.publicKeyPem,
            notBefore: '2025-01-01T00:00:00Z',
            notAfter: '2028-12-31T00:00:00Z',
            status: 'active',
          },
        ],
        revokedKeyIds: [],
      }),
      'utf8',
    );
    const signedCli = await runFiniteCommand({
      argv: [
        process.execPath,
        path.join(REPO_ROOT, 'scripts/release-key-ring.ts'),
        'sign',
        '--ring',
        ringInputFile,
        '--root-key',
        rootPrivFile,
        '--out-dir',
        ringOutDir,
      ],
      cwd: REPO_ROOT,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 * 1024 } },
      timeoutMs: 30_000,
    });
    expect(signedCli.exitCode).toBe(0);
    const verifiedCli = await runFiniteCommand({
      argv: [
        process.execPath,
        path.join(REPO_ROOT, 'scripts/release-key-ring.ts'),
        'verify',
        '--dir',
        ringOutDir,
        '--root-pubkey',
        rootPubFile,
        '--repo',
        'example/stitchdevkit',
        '--now',
        '2026-05-01T00:00:00Z',
      ],
      cwd: REPO_ROOT,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 * 1024 } },
      timeoutMs: 30_000,
    });
    expect(verifiedCli.exitCode).toBe(0);

    // Verify readNodeUpdateStatus -> renderNodeUpdateStatus includes keyRing and devBuild lines.
    await mkdir(paths.stateRoot, { recursive: true });
    await writeReleaseKeyRingFloor(paths.stateRoot, {
      schema: 'stitch-release-key-ring-floor/v1',
      repository: 'example/stitchdevkit',
      version: 2,
      ringSha256: 'a'.repeat(64),
      rootKeyFingerprint: 'b'.repeat(64),
      verifiedKeyId: 'key-a',
      recordedAt: '2026-05-01T00:00:00Z',
    });
    await writeFile(
      path.join(paths.stateRoot, NODE_DEV_BUILD_FILE),
      JSON.stringify({
        schema: 'node-dev-delivery/v1',
        baseVersion: '0.297.0',
        generationName: '0.297.0-dev.123456789abc',
        buildHash: 'c'.repeat(64),
        sourceLabel: 'working-tree@deadbeef',
        installedAt: '2026-05-01T00:00:00Z',
        previousReleaseVersion: '0.297.0',
        previousBinarySha256: null,
        holdCreatedByDevDelivery: true,
      }),
      'utf8',
    );
    const liveStatus = await readNodeUpdateStatus({
      platform: process.platform,
      targetRoot: workRoot,
      homeDirectory: workRoot,
    });
    const rendered = renderNodeUpdateStatus(liveStatus);
    expect(rendered).toMatch(/\n {2}Key ring +v2 · key key-a\n/u);
    expect(rendered).toMatch(
      /\n {2}Dev build +0\.297\.0-dev\.123456789abc from working-tree@/u,
    );
  });
});
