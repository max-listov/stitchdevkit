import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  RELEASE_KEYS_FILE,
  RELEASE_KEYS_SIG_FILE,
  type ReleaseKeyRing,
  signReleaseKeyRing,
} from '../packages/sdk/release/src/node/update/release-key-ring.ts';
import { DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM } from '../packages/sdk/release/src/node/update/source-github-releases.ts';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import { THIRD_PARTY_NOTICES_FILE } from '../scripts/dependency-inventory.ts';
import {
  assemblePublicRelease,
  PUBLIC_RELEASE_INSTALLER_FILE,
  PUBLIC_RELEASE_KEY_ID,
  PUBLIC_RELEASE_KEY_ROTATION_POLICY,
  PUBLIC_RELEASE_MANIFEST_FILE,
  PUBLIC_RELEASE_PLATFORMS,
  PUBLIC_RELEASE_REPOSITORY,
  PublicReleaseManifestSchema,
  runPublicationGuardCli,
  trafficSwitchReleaseArtifacts,
  verifyPublicReleaseDirectory,
} from '../scripts/publication-guard.ts';
import {
  loadVerifiedReleaseKeyRing,
  resolvePublicationRootPublicKeyPem,
} from '../scripts/publication-release-key-authority.ts';
import {
  githubRepositoryFromUrl,
  verifyReleaseKeyRingAssets,
} from '../scripts/publication-release-verification.ts';
import { runReleaseKeyRingCli } from '../scripts/release-key-ring.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const REPOSITORY_ROOT = path.resolve(import.meta.dir, '..');
const GUARD_SCRIPT = path.join(REPOSITORY_ROOT, 'scripts/publication-guard.ts');
const KEY_RING_SCRIPT = path.join(REPOSITORY_ROOT, 'scripts/release-key-ring.ts');
const FIXED_NOW = new Date('2026-06-01T00:00:00Z');
const tempRoot = temporaryRoots();

function generateEd25519Pair(): { privateKeyPem: string; publicKeyPem: string } {
  const pair = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: String(pair.privateKey.export({ type: 'pkcs8', format: 'pem' })),
    publicKeyPem: String(pair.publicKey.export({ type: 'spki', format: 'pem' })),
  };
}

function flipLastByte(bytes: Uint8Array): Uint8Array {
  const mutated = new Uint8Array(bytes);
  const lastIndex = mutated.length - 1;
  mutated[lastIndex] = (mutated[lastIndex] ?? 0) ^ 0xff;
  return mutated;
}

function buildSignedKeyRing(input: {
  repository: string;
  rootPrivateKeyPem: string;
  activePublicKeyPem: string;
  revokedPublicKeyPem?: string;
  issuedAt?: string;
  expiresAt?: string;
  version?: number;
}): { ringText: string; signatureBytes: Uint8Array } {
  const keys: ReleaseKeyRing['keys'] = [
    {
      keyId: 'active-release-key',
      publicKeyPem: input.activePublicKeyPem,
      notBefore: '2025-01-01T00:00:00Z',
      notAfter: '2029-12-31T00:00:00Z',
      status: 'active',
    },
  ];
  if (input.revokedPublicKeyPem !== undefined) {
    keys.push({
      keyId: 'revoked-release-key',
      publicKeyPem: input.revokedPublicKeyPem,
      notBefore: '2025-01-01T00:00:00Z',
      notAfter: '2029-12-31T00:00:00Z',
      status: 'revoked',
    });
  }
  return signReleaseKeyRing({
    ring: {
      schema: 'stitch-release-keys/v1',
      tool: 'stitchdevkit',
      repository: input.repository,
      version: input.version ?? 1,
      issuedAt: input.issuedAt ?? '2025-01-01T00:00:00Z',
      expiresAt: input.expiresAt ?? '2029-12-31T00:00:00Z',
      keys,
      revokedKeyIds:
        input.revokedPublicKeyPem !== undefined ? ['revoked-release-key'] : [],
    },
    rootPrivateKeyPem: input.rootPrivateKeyPem,
  });
}

async function writeMinimalReleaseDirectory(input: {
  releaseDir: string;
  signingPrivateKeyPem?: string;
  ringText?: string;
  ringSignatureBytes?: Uint8Array;
  /** Leave one switch binary out of the release, as a release that forgot it would. */
  withoutSwitch?: 'amd64' | 'arm64';
}): Promise<void> {
  await mkdir(input.releaseDir, { recursive: true });
  const tarballName = 'stitchdevkit-0.297.0.tgz';
  const tarballBytes = Buffer.from('synthetic-tarball-bytes\n', 'utf8');
  const installerBytes = Buffer.from('#!/bin/sh\nexit 0\n', 'utf8');
  const noticesBytes = Buffer.from('Third-party notices\n', 'utf8');

  await writeFile(path.join(input.releaseDir, tarballName), tarballBytes);
  const installerPath = path.join(input.releaseDir, PUBLIC_RELEASE_INSTALLER_FILE);
  await writeFile(installerPath, installerBytes);
  await chmod(installerPath, 0o755);
  await writeFile(path.join(input.releaseDir, THIRD_PARTY_NOTICES_FILE), noticesBytes);
  /* The switch binaries a DevKit release carries, here as synthetic bytes. */
  const switches = trafficSwitchReleaseArtifacts('0.297.0')
    .filter((artifact) => artifact.arch !== input.withoutSwitch)
    .map((artifact) => ({
      ...artifact,
      bytes: Buffer.from(`synthetic ${artifact.arch} switch\n`, 'utf8'),
    }));
  for (const artifact of switches)
    await writeFile(path.join(input.releaseDir, artifact.name), artifact.bytes);

  const manifest = PublicReleaseManifestSchema.parse({
    schema: 'stitch-release-manifest/v1',
    tool: 'stitchdevkit',
    version: '0.297.0',
    tag: 'v0.297.0',
    keyId: PUBLIC_RELEASE_KEY_ID,
    publicKeyPem: DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM.trim(),
    keyRotationPolicy: PUBLIC_RELEASE_KEY_ROTATION_POLICY,
    platforms: [...PUBLIC_RELEASE_PLATFORMS],
    artifacts: [
      {
        name: tarballName,
        kind: 'package-archive',
        sha256: sha256Hex(tarballBytes),
        bytes: tarballBytes.length,
        platforms: [...PUBLIC_RELEASE_PLATFORMS],
      },
      {
        name: PUBLIC_RELEASE_INSTALLER_FILE,
        kind: 'installer',
        sha256: sha256Hex(installerBytes),
        bytes: installerBytes.length,
        platforms: [...PUBLIC_RELEASE_PLATFORMS],
      },
      {
        name: THIRD_PARTY_NOTICES_FILE,
        kind: 'notices',
        sha256: sha256Hex(noticesBytes),
        bytes: noticesBytes.length,
        platforms: [...PUBLIC_RELEASE_PLATFORMS],
      },
      ...switches.map((artifact) => ({
        name: artifact.name,
        kind: artifact.kind,
        sha256: sha256Hex(artifact.bytes),
        bytes: artifact.bytes.length,
        platforms: artifact.platforms,
      })),
    ],
  });
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await writeFile(
    path.join(input.releaseDir, PUBLIC_RELEASE_MANIFEST_FILE),
    manifestBytes,
  );

  const checksumEntries: ReadonlyArray<readonly [string, Uint8Array]> = [
    [tarballName, tarballBytes],
    [PUBLIC_RELEASE_INSTALLER_FILE, installerBytes],
    [PUBLIC_RELEASE_MANIFEST_FILE, manifestBytes],
    [THIRD_PARTY_NOTICES_FILE, noticesBytes],
    ...switches.map((artifact): readonly [string, Uint8Array] => [
      artifact.name,
      artifact.bytes,
    ]),
  ];
  const checksumsText = `${[...checksumEntries]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, bytes]) => `${sha256Hex(bytes)}  ${name}`)
    .join('\n')}\n`;
  await writeFile(path.join(input.releaseDir, 'SHA256SUMS'), checksumsText);

  if (input.signingPrivateKeyPem !== undefined) {
    const sig = new Uint8Array(
      sign(null, Buffer.from(checksumsText, 'utf8'), input.signingPrivateKeyPem),
    );
    await writeFile(path.join(input.releaseDir, 'SHA256SUMS.sig'), sig);
  }
  if (input.ringText !== undefined) {
    await writeFile(
      path.join(input.releaseDir, RELEASE_KEYS_FILE),
      input.ringText,
      'utf8',
    );
  }
  if (input.ringSignatureBytes !== undefined) {
    await writeFile(
      path.join(input.releaseDir, RELEASE_KEYS_SIG_FILE),
      input.ringSignatureBytes,
    );
  }
}

describe('publication guard release key ring verification', () => {
  test('derives publication repository from canonical GitHub URL and fails closed when no root public key is available', async () => {
    expect(
      githubRepositoryFromUrl('https://github.com/max-listov/stitchdevkit.git'),
    ).toBe(PUBLIC_RELEASE_REPOSITORY);
    expect(PUBLIC_RELEASE_REPOSITORY).toBe('max-listov/stitchdevkit');
    expect(() =>
      githubRepositoryFromUrl('http://github.com/max-listov/stitchdevkit'),
    ).toThrow('publication-guard-unsupported-repository-url');
    expect(() =>
      githubRepositoryFromUrl('https://example.com/max-listov/stitchdevkit'),
    ).toThrow('publication-guard-unsupported-repository-url');
    expect(() =>
      githubRepositoryFromUrl('https://user@github.com/max-listov/stitchdevkit.git'),
    ).toThrow('publication-guard-unsupported-repository-url');
    expect(() => githubRepositoryFromUrl('not-a-url')).toThrow(
      'publication-guard-unsupported-repository-url',
    );

    // Negative control: neither explicit key nor pinned default -> explicit named refusal.
    expect(() => resolvePublicationRootPublicKeyPem(undefined)).toThrow(
      'publication-guard-root-public-key-required',
    );

    // Positive + negative control with an explicit root public key: verifies via that key.
    const root = await tempRoot('pub-ring-explicit-root-key-');
    const rootPair = generateEd25519Pair();
    const activePair = generateEd25519Pair();
    expect(resolvePublicationRootPublicKeyPem(rootPair.publicKeyPem)).toBe(
      rootPair.publicKeyPem,
    );
    const signed = buildSignedKeyRing({
      repository: PUBLIC_RELEASE_REPOSITORY,
      rootPrivateKeyPem: rootPair.privateKeyPem,
      activePublicKeyPem: activePair.publicKeyPem,
    });
    const ringPath = path.join(root, RELEASE_KEYS_FILE);
    const sigPath = path.join(root, RELEASE_KEYS_SIG_FILE);
    const badSigPath = path.join(root, 'bad.sig');
    await writeFile(ringPath, signed.ringText, 'utf8');
    await writeFile(sigPath, signed.signatureBytes);
    await writeFile(badSigPath, flipLastByte(signed.signatureBytes));

    const loaded = await loadVerifiedReleaseKeyRing({
      repository: PUBLIC_RELEASE_REPOSITORY,
      keyRingPath: ringPath,
      keyRingSignaturePath: sigPath,
      rootPublicKeyPem: rootPair.publicKeyPem,
      now: FIXED_NOW,
    });
    expect(loaded).not.toBeNull();
    expect(loaded?.verifiedRing.rootKeyFingerprint).not.toBe('0'.repeat(64));
    expect(loaded?.verifiedRing.ring.repository).toBe(PUBLIC_RELEASE_REPOSITORY);

    await expect(
      loadVerifiedReleaseKeyRing({
        repository: PUBLIC_RELEASE_REPOSITORY,
        keyRingPath: ringPath,
        keyRingSignaturePath: badSigPath,
        rootPublicKeyPem: rootPair.publicKeyPem,
        now: FIXED_NOW,
      }),
    ).rejects.toThrow('invalid-key-ring-signature');
  });

  test('refuses corrupted release-keys.json.sig under every assemble flag combination (API and CLI)', async () => {
    const root = await tempRoot('pub-ring-corrupt-sig-');
    const rootPair = generateEd25519Pair();
    const otherRootPair = generateEd25519Pair();
    const activePair = generateEd25519Pair();
    const signed = buildSignedKeyRing({
      repository: PUBLIC_RELEASE_REPOSITORY,
      rootPrivateKeyPem: rootPair.privateKeyPem,
      activePublicKeyPem: activePair.publicKeyPem,
    });
    const ringPath = path.join(root, RELEASE_KEYS_FILE);
    const corruptSigPath = path.join(root, RELEASE_KEYS_SIG_FILE);
    const validSigPath = path.join(root, 'valid.sig');
    const signKeyPath = path.join(root, 'sign-private.pem');
    const rootPubPath = path.join(root, 'root-public.pem');
    await writeFile(ringPath, signed.ringText, 'utf8');
    await writeFile(corruptSigPath, flipLastByte(signed.signatureBytes));
    await writeFile(validSigPath, signed.signatureBytes);
    await writeFile(signKeyPath, activePair.privateKeyPem, 'utf8');
    await writeFile(rootPubPath, rootPair.publicKeyPem, 'utf8');

    // API flag matrix for corrupted signature: with/without rootPublicKeyPem x with/without privateKeyPem.
    await Promise.all([
      expect(
        assemblePublicRelease({
          repositoryRoot: REPOSITORY_ROOT,
          outputRoot: path.join(root, 'out-1'),
          privateKeyPem: activePair.privateKeyPem,
          keyRingPath: ringPath,
          keyRingSignaturePath: corruptSigPath,
          rootPublicKeyPem: rootPair.publicKeyPem,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow('invalid-key-ring-signature'),
      expect(
        assemblePublicRelease({
          repositoryRoot: REPOSITORY_ROOT,
          outputRoot: path.join(root, 'out-2'),
          keyRingPath: ringPath,
          keyRingSignaturePath: corruptSigPath,
          rootPublicKeyPem: rootPair.publicKeyPem,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow('invalid-key-ring-signature'),
      expect(
        assemblePublicRelease({
          repositoryRoot: REPOSITORY_ROOT,
          outputRoot: path.join(root, 'out-3'),
          privateKeyPem: activePair.privateKeyPem,
          keyRingPath: ringPath,
          keyRingSignaturePath: corruptSigPath,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow('publication-guard-root-public-key-required'),
      expect(
        assemblePublicRelease({
          repositoryRoot: REPOSITORY_ROOT,
          outputRoot: path.join(root, 'out-4'),
          keyRingPath: ringPath,
          keyRingSignaturePath: corruptSigPath,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow('publication-guard-root-public-key-required'),
      // Wrong root key against an otherwise valid signature also refuses.
      expect(
        assemblePublicRelease({
          repositoryRoot: REPOSITORY_ROOT,
          outputRoot: path.join(root, 'out-wrong-root'),
          keyRingPath: ringPath,
          keyRingSignaturePath: validSigPath,
          rootPublicKeyPem: otherRootPair.publicKeyPem,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow('invalid-key-ring-signature'),
      // Supplying rootPublicKeyPem without key ring files refuses instead of silently ignoring it.
      expect(
        assemblePublicRelease({
          repositoryRoot: REPOSITORY_ROOT,
          outputRoot: path.join(root, 'out-orphan-root'),
          rootPublicKeyPem: rootPair.publicKeyPem,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow('publication-guard-incomplete-key-ring-options'),
    ]);

    // CLI flag matrix for corrupted signature.
    const cliCases: ReadonlyArray<{
      label: string;
      args: string[];
      expectedError: string;
    }> = [
      {
        label: 'with --root-pubkey and --sign',
        args: [
          '--assemble',
          path.join(root, 'cli-1'),
          '--sign',
          signKeyPath,
          '--key-ring',
          ringPath,
          '--key-ring-sig',
          corruptSigPath,
          '--root-pubkey',
          rootPubPath,
        ],
        expectedError: 'invalid-key-ring-signature',
      },
      {
        label: 'with --root-pubkey without --sign',
        args: [
          '--assemble',
          path.join(root, 'cli-2'),
          '--key-ring',
          ringPath,
          '--key-ring-sig',
          corruptSigPath,
          '--root-pubkey',
          rootPubPath,
        ],
        expectedError: 'invalid-key-ring-signature',
      },
      {
        label: 'without --root-pubkey with --sign',
        args: [
          '--assemble',
          path.join(root, 'cli-3'),
          '--sign',
          signKeyPath,
          '--key-ring',
          ringPath,
          '--key-ring-sig',
          corruptSigPath,
        ],
        expectedError: 'publication-guard-root-public-key-required',
      },
      {
        label: 'without --root-pubkey and without --sign',
        args: [
          '--assemble',
          path.join(root, 'cli-4'),
          '--key-ring',
          ringPath,
          '--key-ring-sig',
          corruptSigPath,
        ],
        expectedError: 'publication-guard-root-public-key-required',
      },
    ];
    await Promise.all(
      cliCases.map(async (entry) => {
        const result = await runProcess(
          ['bun', GUARD_SCRIPT, ...entry.args],
          REPOSITORY_ROOT,
        );
        expect(result.exitCode, `${entry.label}: expected non-zero exit`).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`, entry.label).toContain(
          entry.expectedError,
        );
      }),
    );
  }, 60_000);

  test('refuses a validly signed key ring bound to another repository', async () => {
    const root = await tempRoot('pub-ring-wrong-repo-');
    const rootPair = generateEd25519Pair();
    const activePair = generateEd25519Pair();
    const foreignRing = buildSignedKeyRing({
      repository: 'other-org/other-repo',
      rootPrivateKeyPem: rootPair.privateKeyPem,
      activePublicKeyPem: activePair.publicKeyPem,
    });
    const ringPath = path.join(root, RELEASE_KEYS_FILE);
    const sigPath = path.join(root, RELEASE_KEYS_SIG_FILE);
    const rootPubPath = path.join(root, 'root-public.pem');
    await writeFile(ringPath, foreignRing.ringText, 'utf8');
    await writeFile(sigPath, foreignRing.signatureBytes);
    await writeFile(rootPubPath, rootPair.publicKeyPem, 'utf8');

    await expect(
      assemblePublicRelease({
        repositoryRoot: REPOSITORY_ROOT,
        outputRoot: path.join(root, 'foreign-out'),
        privateKeyPem: activePair.privateKeyPem,
        keyRingPath: ringPath,
        keyRingSignaturePath: sigPath,
        rootPublicKeyPem: rootPair.publicKeyPem,
        now: FIXED_NOW,
      }),
    ).rejects.toThrow('key-ring-repository-mismatch');

    await expect(
      assemblePublicRelease({
        repositoryRoot: REPOSITORY_ROOT,
        outputRoot: path.join(root, 'foreign-out-no-root'),
        keyRingPath: ringPath,
        keyRingSignaturePath: sigPath,
        now: FIXED_NOW,
      }),
    ).rejects.toThrow('publication-guard-root-public-key-required');

    const releaseDir = path.join(root, 'foreign-release');
    await writeMinimalReleaseDirectory({
      releaseDir,
      signingPrivateKeyPem: activePair.privateKeyPem,
      ringText: foreignRing.ringText,
      ringSignatureBytes: foreignRing.signatureBytes,
    });
    await expect(
      verifyPublicReleaseDirectory({
        releaseDir,
        expectSignature: true,
        rootPublicKeyPem: rootPair.publicKeyPem,
        now: FIXED_NOW,
      }),
    ).rejects.toThrow('key-ring-repository-mismatch');

    const cliVerify = await runProcess(
      ['bun', GUARD_SCRIPT, '--verify', releaseDir, '--root-pubkey', rootPubPath],
      REPOSITORY_ROOT,
    );
    expect(cliVerify.exitCode).not.toBe(0);
    expect(`${cliVerify.stdout}\n${cliVerify.stderr}`).toContain(
      'key-ring-repository-mismatch',
    );
  }, 60_000);

  test('verifyPublicReleaseDirectory and --verify CLI enforce ring signature, expiry, signing key status, and root key presence', async () => {
    const root = await tempRoot('pub-ring-verify-dir-');
    const rootPair = generateEd25519Pair();
    const activePair = generateEd25519Pair();
    const revokedPair = generateEd25519Pair();
    const rootPubPath = path.join(root, 'root-public.pem');
    await writeFile(rootPubPath, rootPair.publicKeyPem, 'utf8');

    const validRing = buildSignedKeyRing({
      repository: PUBLIC_RELEASE_REPOSITORY,
      rootPrivateKeyPem: rootPair.privateKeyPem,
      activePublicKeyPem: activePair.publicKeyPem,
      revokedPublicKeyPem: revokedPair.publicKeyPem,
    });

    // Positive control: valid release dir with signed ring and active SHA256SUMS.sig passes API and CLI.
    const okDir = path.join(root, 'ok-release');
    await writeMinimalReleaseDirectory({
      releaseDir: okDir,
      signingPrivateKeyPem: activePair.privateKeyPem,
      ringText: validRing.ringText,
      ringSignatureBytes: validRing.signatureBytes,
    });
    const [verified, cliOk, cliNoRoot] = await Promise.all([
      verifyPublicReleaseDirectory({
        releaseDir: okDir,
        expectSignature: true,
        rootPublicKeyPem: rootPair.publicKeyPem,
        now: FIXED_NOW,
      }),
      runProcess(
        ['bun', GUARD_SCRIPT, '--verify', okDir, '--root-pubkey', rootPubPath],
        REPOSITORY_ROOT,
      ),
      runProcess(['bun', GUARD_SCRIPT, '--verify', okDir], REPOSITORY_ROOT),
    ]);
    expect(verified.assets).toContain(RELEASE_KEYS_FILE);
    expect(verified.assets).toContain(RELEASE_KEYS_SIG_FILE);
    expect(cliOk.exitCode, cliOk.stderr).toBe(0);
    expect(verified.assets).toContain('devkit-switch-0.297.0-linux-arm64');

    // Negative control: a signed release that lacks one switch binary is refused by name.
    const noSwitchDir = path.join(root, 'no-switch-release');
    await writeMinimalReleaseDirectory({
      releaseDir: noSwitchDir,
      signingPrivateKeyPem: activePair.privateKeyPem,
      ringText: validRing.ringText,
      ringSignatureBytes: validRing.signatureBytes,
      withoutSwitch: 'arm64',
    });
    await expect(
      verifyPublicReleaseDirectory({
        releaseDir: noSwitchDir,
        expectSignature: true,
        rootPublicKeyPem: rootPair.publicKeyPem,
        now: FIXED_NOW,
      }),
    ).rejects.toThrow(
      'publication-guard-missing-traffic-switch: devkit-switch-0.297.0-linux-arm64',
    );

    // Negative control: omitting rootPublicKeyPem refuses instead of schema-only parsing.
    await expect(verifyPublicReleaseDirectory({ releaseDir: okDir })).rejects.toThrow(
      'publication-guard-root-public-key-required',
    );
    expect(cliNoRoot.exitCode).not.toBe(0);
    expect(`${cliNoRoot.stdout}\n${cliNoRoot.stderr}`).toContain(
      'publication-guard-root-public-key-required',
    );

    // Negative control: corrupted release-keys.json.sig in releaseDir is refused.
    const corruptSigDir = path.join(root, 'corrupt-sig-release');
    await writeMinimalReleaseDirectory({
      releaseDir: corruptSigDir,
      signingPrivateKeyPem: activePair.privateKeyPem,
      ringText: validRing.ringText,
      ringSignatureBytes: flipLastByte(validRing.signatureBytes),
    });
    await expect(
      verifyPublicReleaseDirectory({
        releaseDir: corruptSigDir,
        expectSignature: true,
        rootPublicKeyPem: rootPair.publicKeyPem,
        now: FIXED_NOW,
      }),
    ).rejects.toThrow('invalid-key-ring-signature');

    // Negative control: expired key ring is refused.
    await expect(
      verifyPublicReleaseDirectory({
        releaseDir: okDir,
        expectSignature: true,
        rootPublicKeyPem: rootPair.publicKeyPem,
        now: new Date('2035-01-01T00:00:00Z'),
      }),
    ).rejects.toThrow('key-ring-expired');

    // Negative control: SHA256SUMS.sig signed by a revoked key in the ring is refused.
    const revokedSigDir = path.join(root, 'revoked-sig-release');
    await writeMinimalReleaseDirectory({
      releaseDir: revokedSigDir,
      signingPrivateKeyPem: revokedPair.privateKeyPem,
      ringText: validRing.ringText,
      ringSignatureBytes: validRing.signatureBytes,
    });
    await expect(
      verifyPublicReleaseDirectory({
        releaseDir: revokedSigDir,
        expectSignature: true,
        rootPublicKeyPem: rootPair.publicKeyPem,
        now: FIXED_NOW,
      }),
    ).rejects.toThrow('key-revoked');

    // Negative control: --root-pubkey given when key ring assets are absent fails closed.
    const pinnedOnlyDir = path.join(root, 'pinned-only-release');
    await writeMinimalReleaseDirectory({
      releaseDir: pinnedOnlyDir,
      signingPrivateKeyPem: activePair.privateKeyPem,
    });
    await expect(
      verifyPublicReleaseDirectory({
        releaseDir: pinnedOnlyDir,
        expectSignature: true,
        rootPublicKeyPem: rootPair.publicKeyPem,
        now: FIXED_NOW,
      }),
    ).rejects.toThrow('publication-guard-missing-key-ring');

    // Negative control: pinned-key release signed by a foreign key fails closed against default pinned key.
    await expect(
      verifyPublicReleaseDirectory({
        releaseDir: pinnedOnlyDir,
        expectSignature: true,
      }),
    ).rejects.toThrow('publication-guard-invalid-signature');

    // Positive control: pinned-key release passes when verified against its matching pinned key.
    const pinnedOk = await verifyPublicReleaseDirectory({
      releaseDir: pinnedOnlyDir,
      expectSignature: true,
      publicKeyPem: activePair.publicKeyPem,
    });
    expect(pinnedOk.assets).not.toContain(RELEASE_KEYS_FILE);

    // Direct helper check: incomplete pair (sig missing) refuses even before root key lookup.
    await rm(path.join(okDir, RELEASE_KEYS_SIG_FILE));
    await expect(
      verifyReleaseKeyRingAssets({
        releaseDir: okDir,
        files: [RELEASE_KEYS_FILE, 'SHA256SUMS'],
        repository: PUBLIC_RELEASE_REPOSITORY,
      }),
    ).rejects.toThrow('publication-guard-incomplete-key-ring');
  }, 60_000);

  test('assemblePublicRelease accepts a valid signed key ring for the publication repository with and without --sign', async () => {
    const root = await tempRoot('pub-ring-valid-assemble-');
    const rootPair = generateEd25519Pair();
    const activePair = generateEd25519Pair();
    const signed = buildSignedKeyRing({
      repository: PUBLIC_RELEASE_REPOSITORY,
      rootPrivateKeyPem: rootPair.privateKeyPem,
      activePublicKeyPem: activePair.publicKeyPem,
    });
    const ringPath = path.join(root, RELEASE_KEYS_FILE);
    const sigPath = path.join(root, RELEASE_KEYS_SIG_FILE);
    const rootPubPath = path.join(root, 'root-public.pem');
    await writeFile(ringPath, signed.ringText, 'utf8');
    await writeFile(sigPath, signed.signatureBytes);
    await writeFile(rootPubPath, rootPair.publicKeyPem, 'utf8');

    const [withSign, withoutSign] = await Promise.all([
      assemblePublicRelease({
        repositoryRoot: REPOSITORY_ROOT,
        outputRoot: path.join(root, 'signed-out'),
        privateKeyPem: activePair.privateKeyPem,
        keyRingPath: ringPath,
        keyRingSignaturePath: sigPath,
        rootPublicKeyPem: rootPair.publicKeyPem,
        now: FIXED_NOW,
      }),
      assemblePublicRelease({
        repositoryRoot: REPOSITORY_ROOT,
        outputRoot: path.join(root, 'unsigned-out'),
        keyRingPath: ringPath,
        keyRingSignaturePath: sigPath,
        rootPublicKeyPem: rootPair.publicKeyPem,
        now: FIXED_NOW,
      }),
    ]);
    expect(withSign.keyRingPath).toBe(path.join(withSign.releaseDir, RELEASE_KEYS_FILE));
    expect(withSign.keyRingSignaturePath).toBe(
      path.join(withSign.releaseDir, RELEASE_KEYS_SIG_FILE),
    );
    expect(withoutSign.signaturePath).toBeNull();
    expect(withoutSign.keyRingPath).toBe(
      path.join(withoutSign.releaseDir, RELEASE_KEYS_FILE),
    );
    const [cliVerifySigned] = await Promise.all([
      runProcess(
        [
          'bun',
          GUARD_SCRIPT,
          '--verify',
          withSign.releaseDir,
          '--root-pubkey',
          rootPubPath,
        ],
        REPOSITORY_ROOT,
      ),
      verifyPublicReleaseDirectory({
        releaseDir: withoutSign.releaseDir,
        rootPublicKeyPem: rootPair.publicKeyPem,
        now: FIXED_NOW,
      }),
    ]);
    expect(cliVerifySigned.exitCode, cliVerifySigned.stderr).toBe(0);
  }, 120_000);

  test('pinned mode refuses foreign signing keys at assemble and verify (API and CLI) and accepts valid pinned signatures', async () => {
    const root = await tempRoot('pub-pinned-signing-');
    const pinnedPair = generateEd25519Pair();
    const foreignPair = generateEd25519Pair();
    const rootPair = generateEd25519Pair();
    const pinnedPrivPath = path.join(root, 'pinned-private.pem');
    const pinnedPubPath = path.join(root, 'pinned-public.pem');
    const foreignPrivPath = path.join(root, 'foreign-private.pem');
    const foreignPubPath = path.join(root, 'foreign-public.pem');
    await Promise.all([
      writeFile(pinnedPrivPath, pinnedPair.privateKeyPem, 'utf8'),
      writeFile(pinnedPubPath, pinnedPair.publicKeyPem, 'utf8'),
      writeFile(foreignPrivPath, foreignPair.privateKeyPem, 'utf8'),
      writeFile(foreignPubPath, foreignPair.publicKeyPem, 'utf8'),
    ]);

    const ring = buildSignedKeyRing({
      repository: PUBLIC_RELEASE_REPOSITORY,
      rootPrivateKeyPem: rootPair.privateKeyPem,
      activePublicKeyPem: pinnedPair.publicKeyPem,
    });
    const ringPath = path.join(root, RELEASE_KEYS_FILE);
    const ringSigPath = path.join(root, RELEASE_KEYS_SIG_FILE);
    await Promise.all([
      writeFile(ringPath, ring.ringText, 'utf8'),
      writeFile(ringSigPath, ring.signatureBytes),
    ]);

    const [, cliForeignDefault] = await Promise.all([
      // Negative control: assembling with a foreign signing key without a matching pinned public key refuses.
      expect(
        assemblePublicRelease({
          repositoryRoot: REPOSITORY_ROOT,
          outputRoot: path.join(root, 'foreign-default-out'),
          privateKeyPem: foreignPair.privateKeyPem,
        }),
      ).rejects.toThrow('publication-guard-signing-key-mismatch'),
      // Negative control: CLI --assemble --sign with a foreign key refuses against DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM.
      runProcess(
        [
          'bun',
          GUARD_SCRIPT,
          '--assemble',
          path.join(root, 'cli-foreign-default'),
          '--sign',
          foreignPrivPath,
        ],
        REPOSITORY_ROOT,
      ),
      // Negative control: assembling with a foreign key against an explicit pinned key refuses.
      expect(
        assemblePublicRelease({
          repositoryRoot: REPOSITORY_ROOT,
          outputRoot: path.join(root, 'foreign-explicit-out'),
          privateKeyPem: foreignPair.privateKeyPem,
          publicKeyPem: pinnedPair.publicKeyPem,
        }),
      ).rejects.toThrow('publication-guard-signing-key-mismatch'),
      // Negative control: assembling with a foreign key not in the verified key ring refuses.
      expect(
        assemblePublicRelease({
          repositoryRoot: REPOSITORY_ROOT,
          outputRoot: path.join(root, 'foreign-ring-out'),
          privateKeyPem: foreignPair.privateKeyPem,
          keyRingPath: ringPath,
          keyRingSignaturePath: ringSigPath,
          rootPublicKeyPem: rootPair.publicKeyPem,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow('invalid-signature'),
      // Negative control: conflicting pinned publicKeyPem and key-ring options refuse.
      expect(
        assemblePublicRelease({
          repositoryRoot: REPOSITORY_ROOT,
          outputRoot: path.join(root, 'conflict-out'),
          publicKeyPem: pinnedPair.publicKeyPem,
          keyRingPath: ringPath,
          keyRingSignaturePath: ringSigPath,
          rootPublicKeyPem: rootPair.publicKeyPem,
        }),
      ).rejects.toThrow('publication-guard-conflicting-key-options'),
    ]);
    expect(cliForeignDefault.exitCode).not.toBe(0);
    expect(`${cliForeignDefault.stdout}\n${cliForeignDefault.stderr}`).toContain(
      'publication-guard-signing-key-mismatch',
    );

    // Positive control: CLI --assemble --sign --pubkey with matching pair succeeds (warm library cache).
    const okOut = path.join(root, 'pinned-ok-out');
    const cliOut: string[] = [];
    const cliErr: string[] = [];
    const cliAssembleOk = await runPublicationGuardCli(
      ['--assemble', okOut, '--sign', pinnedPrivPath, '--pubkey', pinnedPubPath],
      {
        repositoryRoot: REPOSITORY_ROOT,
        stdout: (line) => cliOut.push(line),
        stderr: (line) => cliErr.push(line),
      },
    );
    expect(cliAssembleOk, cliErr.join('\n')).toBe(0);
    expect(cliOut.join('\n')).toContain('assembled public release');
    const okReleaseDir = path.join(okOut, 'release');

    const [cliVerifyOk, cliVerifyDefault, cliVerifyWrongPub] = await Promise.all([
      // Positive control: CLI --verify --pubkey accepts a valid pinned signature.
      runProcess(
        ['bun', GUARD_SCRIPT, '--verify', okReleaseDir, '--pubkey', pinnedPubPath],
        REPOSITORY_ROOT,
      ),
      // Negative control: CLI --verify without --pubkey refuses against DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM.
      runProcess(['bun', GUARD_SCRIPT, '--verify', okReleaseDir], REPOSITORY_ROOT),
      // Negative control: CLI --verify --pubkey with a different public key refuses.
      runProcess(
        ['bun', GUARD_SCRIPT, '--verify', okReleaseDir, '--pubkey', foreignPubPath],
        REPOSITORY_ROOT,
      ),
    ]);
    expect(cliVerifyOk.exitCode, cliVerifyOk.stderr).toBe(0);
    expect(cliVerifyDefault.exitCode).not.toBe(0);
    expect(`${cliVerifyDefault.stdout}\n${cliVerifyDefault.stderr}`).toContain(
      'publication-guard-invalid-signature',
    );
    expect(cliVerifyWrongPub.exitCode).not.toBe(0);
    expect(`${cliVerifyWrongPub.stdout}\n${cliVerifyWrongPub.stderr}`).toContain(
      'publication-guard-invalid-signature',
    );

    // Negative control: tampered SHA256SUMS.sig in pinned mode refuses against the matching pinned key.
    const tamperedDir = path.join(root, 'tampered-pinned');
    await writeMinimalReleaseDirectory({
      releaseDir: tamperedDir,
      signingPrivateKeyPem: pinnedPair.privateKeyPem,
    });
    const origSig = new Uint8Array(
      await Bun.file(path.join(tamperedDir, 'SHA256SUMS.sig')).arrayBuffer(),
    );
    await writeFile(path.join(tamperedDir, 'SHA256SUMS.sig'), flipLastByte(origSig));
    await expect(
      verifyPublicReleaseDirectory({
        releaseDir: tamperedDir,
        expectSignature: true,
        publicKeyPem: pinnedPair.publicKeyPem,
      }),
    ).rejects.toThrow('publication-guard-invalid-signature');

    // Negative control: --pubkey on a key-ring release directory refuses.
    const ringDir = path.join(root, 'ring-conflict-dir');
    await writeMinimalReleaseDirectory({
      releaseDir: ringDir,
      signingPrivateKeyPem: pinnedPair.privateKeyPem,
      ringText: ring.ringText,
      ringSignatureBytes: ring.signatureBytes,
    });
    await expect(
      verifyPublicReleaseDirectory({
        releaseDir: ringDir,
        publicKeyPem: pinnedPair.publicKeyPem,
      }),
    ).rejects.toThrow('publication-guard-conflicting-key-options');
  }, 120_000);

  test('release-key-ring CLI refuses invalid --now timestamps instead of bypassing the validity window', async () => {
    const root = await tempRoot('key-ring-invalid-now-');
    const rootPair = generateEd25519Pair();
    const activePair = generateEd25519Pair();
    const expiredRing = buildSignedKeyRing({
      repository: PUBLIC_RELEASE_REPOSITORY,
      rootPrivateKeyPem: rootPair.privateKeyPem,
      activePublicKeyPem: activePair.publicKeyPem,
      issuedAt: '2024-01-01T00:00:00Z',
      expiresAt: '2024-12-31T00:00:00Z',
    });
    const ringDir = path.join(root, 'expired-ring');
    const rootPubPath = path.join(root, 'root-public.pem');
    await mkdir(ringDir, { recursive: true });
    await writeFile(path.join(ringDir, RELEASE_KEYS_FILE), expiredRing.ringText, 'utf8');
    await writeFile(
      path.join(ringDir, RELEASE_KEYS_SIG_FILE),
      expiredRing.signatureBytes,
    );
    await writeFile(rootPubPath, rootPair.publicKeyPem, 'utf8');

    // Negative control: `--now garbage` on an expired ring refuses with exit 2 (never NaN-bypasses expiry).
    const invalidValues = ['garbage', 'not-a-date', '2026-13-45T99:99:99Z', ''];
    for (const badNow of invalidValues) {
      const stderrLines: string[] = [];
      const code = await runReleaseKeyRingCli(
        [
          'verify',
          '--dir',
          ringDir,
          '--root-pubkey',
          rootPubPath,
          '--repo',
          PUBLIC_RELEASE_REPOSITORY,
          '--now',
          badNow,
        ],
        { stdout: () => {}, stderr: (line) => stderrLines.push(line) },
      );
      expect(code, `badNow=${JSON.stringify(badNow)}`).toBe(2);
      expect(stderrLines.join('\n')).toContain('release-key-ring-invalid-now');
    }

    // Negative control: bare `--now` without a value refuses with exit 2.
    const missingErr: string[] = [];
    expect(
      await runReleaseKeyRingCli(
        [
          'verify',
          '--dir',
          ringDir,
          '--root-pubkey',
          rootPubPath,
          '--repo',
          PUBLIC_RELEASE_REPOSITORY,
          '--now',
        ],
        { stdout: () => {}, stderr: (line) => missingErr.push(line) },
      ),
    ).toBe(2);
    expect(missingErr.join('\n')).toContain('release-key-ring-invalid-now');

    // Subprocess negative control: `--now garbage` exits 2 with named error.
    const cliBadNow = await runProcess(
      [
        'bun',
        KEY_RING_SCRIPT,
        'verify',
        '--dir',
        ringDir,
        '--root-pubkey',
        rootPubPath,
        '--repo',
        PUBLIC_RELEASE_REPOSITORY,
        '--now',
        'garbage',
      ],
      REPOSITORY_ROOT,
    );
    expect(cliBadNow.exitCode).toBe(2);
    expect(`${cliBadNow.stdout}\n${cliBadNow.stderr}`).toContain(
      'release-key-ring-invalid-now',
    );

    // Positive control: valid ISO timestamp inside window passes, outside window enforces expiry.
    const okOut: string[] = [];
    expect(
      await runReleaseKeyRingCli(
        [
          'verify',
          '--dir',
          ringDir,
          '--root-pubkey',
          rootPubPath,
          '--repo',
          PUBLIC_RELEASE_REPOSITORY,
          '--now',
          '2024-06-01T00:00:00Z',
        ],
        { stdout: (line) => okOut.push(line), stderr: () => {} },
      ),
    ).toBe(0);
    expect(okOut.join('\n')).toContain('"status": "verified"');

    // Valid offset timestamp inside window also passes.
    expect(
      await runReleaseKeyRingCli(
        [
          'verify',
          '--dir',
          ringDir,
          '--root-pubkey',
          rootPubPath,
          '--repo',
          PUBLIC_RELEASE_REPOSITORY,
          '--now',
          '2024-06-01T08:00:00+08:00',
        ],
        { stdout: () => {}, stderr: () => {} },
      ),
    ).toBe(0);

    // Valid ISO timestamp after expiresAt enforces key-ring-expired.
    await expect(
      runReleaseKeyRingCli(
        [
          'verify',
          '--dir',
          ringDir,
          '--root-pubkey',
          rootPubPath,
          '--repo',
          PUBLIC_RELEASE_REPOSITORY,
          '--now',
          '2025-06-01T00:00:00Z',
        ],
        { stdout: () => {}, stderr: () => {} },
      ),
    ).rejects.toThrow('key-ring-expired');
  }, 60_000);
});
