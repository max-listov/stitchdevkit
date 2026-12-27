import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type InstallableReleaseDeclaration,
  sealInstallableRelease,
} from 'stitchdevkit/release/installable';
import { PRODUCT_RELEASE_FILES, type ProductReleaseManifest } from 'stitchkit/products';
import {
  RELEASE_KEYS_FILE,
  RELEASE_KEYS_SIG_FILE,
  selectVerifiedReleaseSigningKey,
  type VerifiedReleaseKeyRing,
} from '../packages/sdk/release/src/node/update/release-key-ring.ts';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import { fileSha256 } from '../packages/sdk/src/file-sha256.ts';
import { RELEASE_PUBLIC_KEY_PEM } from '../packages/sdk/src/product-entry.ts';
import {
  assertValidNow,
  exportEd25519SpkiPem,
  type LoadedVerifiedReleaseKeyRing,
  loadVerifiedReleaseKeyRing,
  type ReleaseVerificationOptions,
  resolveAuthorizedReleasePublicKey,
  verifyPinnedReleaseSignature,
} from './publication-release-key-authority.ts';
import { devkitInstaller } from './release/installed-program.ts';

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

interface ReleaseManifestLayout {
  readonly manifestFile: string;
  readonly installerFile: string;
  readonly noticesFile: string;
  readonly parseManifest: (raw: unknown) => {
    assets: ProductReleaseManifest['assets'];
  };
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
      declaration: InstallableReleaseDeclaration;
      /** Not every system has its program: enough for a test, refused in a release. */
      partial: boolean;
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
  const { signedWith } = await sealInstallableRelease({
    folder: input.releaseDir,
    installer: devkitInstaller({ [input.keyId]: publicKeyPem }),
    partial: input.partial,
    release: input.declaration,
    ...(input.privateKeyPem === undefined ? {} : { privateKeys: [input.privateKeyPem] }),
  });
  const tarballSha256 = await fileSha256(path.join(input.releaseDir, input.tarballName));
  const manifestPath = path.join(input.releaseDir, PRODUCT_RELEASE_FILES.manifest);
  const checksumsPath = path.join(input.releaseDir, PRODUCT_RELEASE_FILES.sums);
  const signaturePath =
    signedWith.length === 0
      ? null
      : path.join(input.releaseDir, PRODUCT_RELEASE_FILES.signature);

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
      input.pinnedPublicKeyPem ?? RELEASE_PUBLIC_KEY_PEM,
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

  const manifestText = await readFile(path.join(releaseDir, input.manifestFile), 'utf8');
  const manifest = input.parseManifest(JSON.parse(manifestText));
  const verifiedDigests = new Map<string, string>([
    [input.manifestFile, sha256Hex(manifestText)],
  ]);
  for (const artifact of manifest.assets) {
    if (!files.includes(artifact.name)) {
      throw new Error(`publication-guard-manifest-missing-artifact: ${artifact.name}`);
    }
  }
  const artifactBuffers = await Promise.all(
    manifest.assets.map((artifact) => readFile(path.join(releaseDir, artifact.name))),
  );
  for (const [index, artifact] of manifest.assets.entries()) {
    const bytes = artifactBuffers[index];
    if (!bytes || bytes.length !== artifact.bytes) {
      throw new Error(`publication-guard-manifest-size-mismatch: ${artifact.name}`);
    }
    const digest = sha256Hex(bytes);
    if (digest !== artifact.sha256) {
      throw new Error(`publication-guard-manifest-digest-mismatch: ${artifact.name}`);
    }
    verifiedDigests.set(artifact.name, digest);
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
    const actualDigest =
      verifiedDigests.get(filename) ??
      sha256Hex(await readFile(path.join(releaseDir, filename)));
    if (actualDigest !== expectedDigest) {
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
