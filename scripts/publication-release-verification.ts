import { createPublicKey, type KeyObject, sign, verify } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_GITHUB_RELEASE_ROOT_PUBLIC_KEY_PEM,
  RELEASE_KEYS_FILE,
  RELEASE_KEYS_SIG_FILE,
  selectVerifiedReleaseSigningKey,
  type VerifiedReleaseKeyRing,
  verifySignedReleaseKeyRing,
} from '../packages/sdk/release/src/node/update/release-key-ring.ts';
import { DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM } from '../packages/sdk/release/src/node/update/source-github-releases.ts';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';

const GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

const FORBIDDEN_PUBLIC_RELEASE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['rollback-artifact-in-public-release', /rollback/i],
  ['private-key-in-public-release', /\.(?:pem|key|p12)$/i],
  ['internal-origin-in-public-release', /(?:^|[-_])origin(?:[-_.]|$)/i],
  ['internal-manifest-in-public-release', /\.manifest\.json$/i],
];

const ALLOWED_UNLISTED_ASSETS = new Set([
  'SHA256SUMS',
  'SHA256SUMS.sig',
  RELEASE_KEYS_FILE,
  RELEASE_KEYS_SIG_FILE,
]);

export interface PublicReleaseArtifactDigest {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface LoadedVerifiedReleaseKeyRing {
  readonly ringBytes: Uint8Array;
  readonly ringSignatureBytes: Uint8Array;
  readonly verifiedRing: VerifiedReleaseKeyRing;
  readonly rootPublicKeyPem: string;
}

interface ReleaseManifestLayout {
  readonly manifestFile: string;
  readonly installerFile: string;
  readonly noticesFile: string;
  readonly parseManifest: (raw: unknown) => {
    artifacts: readonly PublicReleaseArtifactDigest[];
  };
}

interface ReleaseVerificationOptions {
  readonly repository: string;
  readonly pinnedPublicKeyPem?: string;
  readonly rootPublicKeyPem?: string;
  readonly now?: Date;
}

/** Parse a canonical HTTPS GitHub repository URL into `<owner>/<repo>`. */
export function githubRepositoryFromUrl(repositoryUrl: string): string {
  let url: URL;
  try {
    url = new URL(repositoryUrl);
  } catch {
    // tolerates: malformed URL is refused below with a named publication-guard error.
    throw new Error(`publication-guard-unsupported-repository-url: ${repositoryUrl}`);
  }
  const hasForbiddenPart =
    url.protocol !== 'https:' ||
    url.hostname !== 'github.com' ||
    Boolean(url.port || url.username || url.password || url.search || url.hash);
  const slug = url.pathname.replace(/^\/+/, '').replace(/\.git$/, '');
  if (hasForbiddenPart || !GITHUB_REPOSITORY_PATTERN.test(slug)) {
    throw new Error(`publication-guard-unsupported-repository-url: ${repositoryUrl}`);
  }
  return slug;
}

function assertValidNow(now?: Date): void {
  if (now !== undefined && Number.isNaN(now.getTime())) {
    throw new Error('publication-guard-invalid-now: now must be a valid Date');
  }
}

function exportEd25519SpkiPem(pem: string, kind: 'public' | 'signing'): string {
  const code = `publication-guard-invalid-${kind}-key`;
  let key: KeyObject;
  try {
    key = createPublicKey(pem);
  } catch (error) {
    throw new Error(`${code}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `${code}: expected ed25519 ${kind} key, got ${key.asymmetricKeyType ?? 'unknown'}`,
    );
  }
  return String(key.export({ type: 'spki', format: 'pem' })).trim();
}

function verifyPinnedReleaseSignature(
  sumsBytes: Uint8Array,
  signatureBytes: Uint8Array,
  pinnedPublicKeyPem: string,
): void {
  const canonicalPem = exportEd25519SpkiPem(pinnedPublicKeyPem, 'public');
  let valid = false;
  try {
    valid = verify(null, sumsBytes, createPublicKey(canonicalPem), signatureBytes);
  } catch (error) {
    throw new Error(
      `publication-guard-invalid-signature: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!valid) {
    throw new Error(
      'publication-guard-invalid-signature: SHA256SUMS.sig failed verification against the pinned public key',
    );
  }
}

function resolveAuthorizedReleasePublicKey(input: {
  defaultPublicKeyPem: string;
  pinnedPublicKeyPem?: string;
  privateKeyPem?: string;
  loadedRing: LoadedVerifiedReleaseKeyRing | null;
  now?: Date;
}): string {
  assertValidNow(input.now);
  if (input.pinnedPublicKeyPem !== undefined && input.loadedRing !== null) {
    throw new Error(
      'publication-guard-conflicting-key-options: pinned publicKeyPem cannot be combined with release key ring options',
    );
  }
  const effectivePinned = input.pinnedPublicKeyPem ?? input.defaultPublicKeyPem;
  if (input.privateKeyPem === undefined) {
    return exportEd25519SpkiPem(effectivePinned, 'public');
  }
  const derivedPem = exportEd25519SpkiPem(input.privateKeyPem, 'signing');
  if (input.loadedRing !== null) {
    const probeBytes = new Uint8Array([0]);
    selectVerifiedReleaseSigningKey({
      sumsBytes: probeBytes,
      signatureBytes: new Uint8Array(sign(null, probeBytes, input.privateKeyPem)),
      verifiedRing: input.loadedRing.verifiedRing,
      now: input.now,
    });
    return derivedPem;
  }
  const canonicalPinned = exportEd25519SpkiPem(effectivePinned, 'public');
  if (derivedPem !== canonicalPinned) {
    throw new Error(
      'publication-guard-signing-key-mismatch: signing key public half does not match the pinned public key',
    );
  }
  return canonicalPinned;
}

/**
 * Resolve the Ed25519 root public key used to verify `release-keys.json.sig`.
 * Fails closed whenever neither an explicit key nor a pinned default root key is available.
 */
export function resolvePublicationRootPublicKeyPem(rootPublicKeyPem?: string): string {
  const resolved = rootPublicKeyPem ?? DEFAULT_GITHUB_RELEASE_ROOT_PUBLIC_KEY_PEM;
  if (resolved === null) {
    throw new Error(
      `publication-guard-root-public-key-required: verifying ${RELEASE_KEYS_SIG_FILE} requires --root-pubkey when no default root public key is pinned`,
    );
  }
  return resolved;
}

/**
 * Read and cryptographically verify `release-keys.json` + `release-keys.json.sig`,
 * bound to the target publication repository.
 */
export async function loadVerifiedReleaseKeyRing(
  input: Pick<ReleaseVerificationOptions, 'repository' | 'rootPublicKeyPem' | 'now'> & {
    keyRingPath?: string;
    keyRingSignaturePath?: string;
  },
): Promise<LoadedVerifiedReleaseKeyRing | null> {
  assertValidNow(input.now);
  if (input.keyRingPath === undefined && input.keyRingSignaturePath === undefined) {
    if (input.rootPublicKeyPem !== undefined) {
      throw new Error(
        'publication-guard-incomplete-key-ring-options: rootPublicKeyPem requires both keyRingPath and keyRingSignaturePath',
      );
    }
    return null;
  }
  if (!input.keyRingPath || !input.keyRingSignaturePath) {
    throw new Error('publication-guard-incomplete-key-ring-options');
  }
  const rootPublicKeyPem = resolvePublicationRootPublicKeyPem(input.rootPublicKeyPem);
  const [ringBuffer, ringSigBuffer] = await Promise.all([
    readFile(input.keyRingPath),
    readFile(input.keyRingSignaturePath),
  ]);
  const ringBytes = new Uint8Array(ringBuffer);
  const ringSignatureBytes = new Uint8Array(ringSigBuffer);
  const verifiedRing = verifySignedReleaseKeyRing({
    ringBytes,
    signatureBytes: ringSignatureBytes,
    rootPublicKeyPem,
    repository: input.repository,
    now: input.now,
  });
  return { ringBytes, ringSignatureBytes, verifiedRing, rootPublicKeyPem };
}

/** Validate key-ring / pinned-key options and signing key authority before staging artifacts. */
export async function prepareReleaseSigningAuthority(
  input: ReleaseVerificationOptions & {
    defaultPublicKeyPem: string;
    privateKeyPem?: string;
    keyRingPath?: string;
    keyRingSignaturePath?: string;
  },
): Promise<LoadedVerifiedReleaseKeyRing | null> {
  assertValidNow(input.now);
  if (
    input.pinnedPublicKeyPem !== undefined &&
    (input.keyRingPath !== undefined ||
      input.keyRingSignaturePath !== undefined ||
      input.rootPublicKeyPem !== undefined)
  ) {
    throw new Error(
      'publication-guard-conflicting-key-options: pinned publicKeyPem cannot be combined with release key ring options',
    );
  }
  const loadedRing = await loadVerifiedReleaseKeyRing(input);
  resolveAuthorizedReleasePublicKey({ ...input, loadedRing });
  return loadedRing;
}

function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  return writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Seal `manifest.json`, `SHA256SUMS`, optional `SHA256SUMS.sig`, verified key ring files and
 * sibling `rollback/rollback-note.json`, then run full release-directory verification.
 */
export async function finalizeVerifiedPublicRelease(
  input: ReleaseManifestLayout &
    Pick<ReleaseVerificationOptions, 'repository' | 'pinnedPublicKeyPem' | 'now'> & {
      releaseDir: string;
      rollbackDir: string;
      packageName: string;
      version: string;
      tarballName: string;
      keyId: string;
      defaultPublicKeyPem: string;
      keyRotationPolicy: string;
      platforms: readonly string[];
      privateKeyPem?: string;
      loadedRing: LoadedVerifiedReleaseKeyRing | null;
    },
): Promise<{
  tarballSha256: string;
  manifestPath: string;
  checksumsPath: string;
  signaturePath: string | null;
  keyRingPath: string | null;
  keyRingSignaturePath: string | null;
}> {
  const publicKeyPem = resolveAuthorizedReleasePublicKey(input);
  const [tarballBytes, installerBytes, noticesBytes] = await Promise.all([
    readFile(path.join(input.releaseDir, input.tarballName)),
    readFile(path.join(input.releaseDir, input.installerFile)),
    readFile(path.join(input.releaseDir, input.noticesFile)),
  ]);
  const tarballSha256 = sha256Hex(tarballBytes);
  const artifactEntries: ReadonlyArray<readonly [string, string, Buffer]> = [
    [input.tarballName, 'package-archive', tarballBytes],
    [input.installerFile, 'installer', installerBytes],
    [input.noticesFile, 'notices', noticesBytes],
  ];
  const manifest = input.parseManifest({
    schema: 'stitch-release-manifest/v1',
    tool: 'stitchdevkit',
    version: input.version,
    tag: `v${input.version}`,
    keyId: input.keyId,
    publicKeyPem,
    keyRotationPolicy: input.keyRotationPolicy,
    platforms: [...input.platforms],
    artifacts: artifactEntries.map(([name, kind, bytes]) => ({
      name,
      kind,
      sha256: sha256Hex(bytes),
      bytes: bytes.length,
      platforms: [...input.platforms],
    })),
  });
  const manifestPath = path.join(input.releaseDir, input.manifestFile);
  await writeJsonFile(manifestPath, manifest);

  const checksumLines = await Promise.all(
    [input.tarballName, input.installerFile, input.manifestFile, input.noticesFile]
      .sort()
      .map(
        async (asset) =>
          `${sha256Hex(await readFile(path.join(input.releaseDir, asset)))}  ${asset}`,
      ),
  );
  const checksumsText = `${checksumLines.join('\n')}\n`;
  const checksumsPath = path.join(input.releaseDir, 'SHA256SUMS');
  await writeFile(checksumsPath, checksumsText);

  let signaturePath: string | null = null;
  if (input.privateKeyPem !== undefined) {
    signaturePath = path.join(input.releaseDir, 'SHA256SUMS.sig');
    const checksumsBytes = new Uint8Array(Buffer.from(checksumsText, 'utf8'));
    await writeFile(
      signaturePath,
      new Uint8Array(sign(null, checksumsBytes, input.privateKeyPem)),
    );
  }

  let keyRingPath: string | null = null;
  let keyRingSignaturePath: string | null = null;
  if (input.loadedRing !== null) {
    keyRingPath = path.join(input.releaseDir, RELEASE_KEYS_FILE);
    keyRingSignaturePath = path.join(input.releaseDir, RELEASE_KEYS_SIG_FILE);
    await Promise.all([
      writeFile(keyRingPath, input.loadedRing.ringBytes),
      writeFile(keyRingSignaturePath, input.loadedRing.ringSignatureBytes),
    ]);
  }

  /* Operator-only rollback pointer lives strictly in rollback/, never inside release/. */
  await writeJsonFile(path.join(input.rollbackDir, 'rollback-note.json'), {
    schema: 'public-release-rollback-note/v1',
    package: input.packageName,
    version: input.version,
    tarball: input.tarballName,
    tarballSha256,
  });

  await verifyReleaseDirectoryAssets({
    ...input,
    expectSignature: signaturePath !== null,
    rootPublicKeyPem: input.loadedRing?.rootPublicKeyPem,
    pinnedPublicKeyPem: input.loadedRing === null ? input.pinnedPublicKeyPem : undefined,
  });

  return {
    tarballSha256,
    manifestPath,
    checksumsPath,
    signaturePath,
    keyRingPath,
    keyRingSignaturePath,
  };
}

/**
 * Verify key-ring files and `SHA256SUMS.sig` inside `releaseDir` (either against the verified
 * key ring when present, or against the pinned Ed25519 release signing key otherwise).
 */
export async function verifyReleaseKeyRingAssets(
  input: ReleaseVerificationOptions & { releaseDir: string; files: readonly string[] },
): Promise<VerifiedReleaseKeyRing | null> {
  assertValidNow(input.now);
  const hasKeyRing = input.files.includes(RELEASE_KEYS_FILE);
  const hasKeyRingSig = input.files.includes(RELEASE_KEYS_SIG_FILE);
  if (hasKeyRing !== hasKeyRingSig) {
    throw new Error(
      `publication-guard-incomplete-key-ring: ${RELEASE_KEYS_FILE} and ${RELEASE_KEYS_SIG_FILE} must ship together`,
    );
  }
  if (
    input.pinnedPublicKeyPem !== undefined &&
    (input.rootPublicKeyPem !== undefined || hasKeyRing)
  ) {
    throw new Error(
      `publication-guard-conflicting-key-options: pinned publicKeyPem cannot be combined with rootPublicKeyPem or ${RELEASE_KEYS_FILE}`,
    );
  }
  let verifiedRing: VerifiedReleaseKeyRing | null = null;
  if (hasKeyRing) {
    const loaded = await loadVerifiedReleaseKeyRing({
      ...input,
      keyRingPath: path.join(input.releaseDir, RELEASE_KEYS_FILE),
      keyRingSignaturePath: path.join(input.releaseDir, RELEASE_KEYS_SIG_FILE),
    });
    if (loaded === null) throw new Error('publication-guard-incomplete-key-ring');
    verifiedRing = loaded.verifiedRing;
  } else if (input.rootPublicKeyPem !== undefined) {
    throw new Error(
      `publication-guard-missing-key-ring: ${RELEASE_KEYS_FILE} and ${RELEASE_KEYS_SIG_FILE} are required when rootPublicKeyPem is specified`,
    );
  } else if (input.pinnedPublicKeyPem !== undefined) {
    exportEd25519SpkiPem(input.pinnedPublicKeyPem, 'public');
  }
  if (!input.files.includes('SHA256SUMS.sig')) return verifiedRing;
  const [sumsBuffer, sigBuffer] = await Promise.all([
    readFile(path.join(input.releaseDir, 'SHA256SUMS')),
    readFile(path.join(input.releaseDir, 'SHA256SUMS.sig')),
  ]);
  const sumsBytes = new Uint8Array(sumsBuffer);
  const signatureBytes = new Uint8Array(sigBuffer);
  if (verifiedRing !== null) {
    selectVerifiedReleaseSigningKey({
      sumsBytes,
      signatureBytes,
      verifiedRing,
      now: input.now,
    });
  } else {
    verifyPinnedReleaseSignature(
      sumsBytes,
      signatureBytes,
      input.pinnedPublicKeyPem ?? DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM,
    );
  }
  return verifiedRing;
}

/** Verify all files, manifest digests, `SHA256SUMS` entries, signature and signed key-ring assets in `releaseDir`. */
export async function verifyReleaseDirectoryAssets(
  input: ReleaseManifestLayout &
    ReleaseVerificationOptions & { releaseDir: string; expectSignature?: boolean },
): Promise<{ assets: string[] }> {
  const releaseDir = path.resolve(input.releaseDir);
  const entries = (await readdir(releaseDir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error(`publication-guard-non-file-in-release: ${entry.name}`);
    }
    const forbidden = FORBIDDEN_PUBLIC_RELEASE_PATTERNS.find(([, pattern]) =>
      pattern.test(entry.name),
    );
    if (forbidden) throw new Error(`publication-guard-${forbidden[0]}: ${entry.name}`);
    files.push(entry.name);
  }

  const required: ReadonlyArray<readonly [string, string]> = [
    ['SHA256SUMS', 'publication-guard-missing-sha256sums'],
    [input.manifestFile, `publication-guard-missing-${input.manifestFile}`],
    [input.installerFile, `publication-guard-missing-${input.installerFile}`],
    [input.noticesFile, `publication-guard-missing-${input.noticesFile}`],
  ];
  for (const [file, errorCode] of required) {
    if (!files.includes(file)) throw new Error(errorCode);
  }
  if (input.expectSignature && !files.includes('SHA256SUMS.sig')) {
    throw new Error('publication-guard-missing-signature');
  }

  const manifest = input.parseManifest(
    JSON.parse(await readFile(path.join(releaseDir, input.manifestFile), 'utf8')),
  );
  for (const artifact of manifest.artifacts) {
    if (!files.includes(artifact.name)) {
      throw new Error(`publication-guard-manifest-missing-artifact: ${artifact.name}`);
    }
    const bytes = await readFile(path.join(releaseDir, artifact.name));
    if (bytes.length !== artifact.bytes) {
      throw new Error(`publication-guard-manifest-size-mismatch: ${artifact.name}`);
    }
    if (sha256Hex(bytes) !== artifact.sha256) {
      throw new Error(`publication-guard-manifest-digest-mismatch: ${artifact.name}`);
    }
  }

  const checksums = (await readFile(path.join(releaseDir, 'SHA256SUMS'), 'utf8'))
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const listed = new Set<string>();
  for (const line of checksums) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!match) throw new Error(`publication-guard-malformed-checksum: ${line}`);
    const [, expectedDigest = '', filename = ''] = match;
    if (filename.includes('/') || filename.includes('..')) {
      throw new Error(`publication-guard-unsafe-checksum-path: ${filename}`);
    }
    if (sha256Hex(await readFile(path.join(releaseDir, filename))) !== expectedDigest) {
      throw new Error(`publication-guard-checksum-mismatch: ${filename}`);
    }
    listed.add(filename);
  }

  await verifyReleaseKeyRingAssets({ ...input, releaseDir, files });

  for (const file of files) {
    if (!listed.has(file) && !ALLOWED_UNLISTED_ASSETS.has(file)) {
      throw new Error(`publication-guard-unlisted-release-asset: ${file}`);
    }
  }
  return { assets: files };
}
