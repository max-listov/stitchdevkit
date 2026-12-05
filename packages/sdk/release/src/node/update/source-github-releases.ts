import { createPublicKey, type KeyObject, verify } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile } from '../../../../src/bounded-file.ts';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { DEVKIT_PACKAGE_NAME, packageArchiveName } from '../../../../src/index.ts';
import { ReleaseVersionSchema } from '../../../../src/release-version.ts';
import { NODE_UPDATE_TRANSFER_TIMEOUT_MS, type NodeUpdateSource } from './contract.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import {
  DEFAULT_GITHUB_RELEASE_ROOT_PUBLIC_KEY_PEM,
  RELEASE_KEYS_FILE,
  RELEASE_KEYS_SIG_FILE,
  readReleaseKeyRingFloor,
  selectVerifiedReleaseSigningKey,
  verifySignedReleaseKeyRing,
} from './release-key-ring.ts';
import {
  assertAllowedFetchUrl,
  fetchBoundedWithRedirects,
} from './source-github-releases-http.ts';
import { nodeUpdateHttpBase } from './source-http.ts';
import { NODE_UPDATE_METADATA_MAX_BYTES } from './source-metadata.ts';

/**
 * Default Ed25519 public key for signed GitHub Releases (`SHA256SUMS` + `SHA256SUMS.sig`).
 * Kept in lockstep with `contrib/install.sh`.
 */
export const DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAOVrFh/nmG6zF3h77cA9CNVjP3Y96frJxSjaG4L5qd4w=',
  '-----END PUBLIC KEY-----',
  '',
].join('\n');

export const DEFAULT_GITHUB_RELEASES_API_BASE = 'https://api.github.com';
const PUBLIC_KEY_MAX_BYTES = 64 * 1024;
const SIGNATURE_MAX_BYTES = 4 * 1024;
const GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SHA256_LINE_PATTERN = /^([a-f0-9]{64})[ \t]+\*?([^\r\n]+)$/;

export type GithubReleasesNodeUpdateSource = Extract<
  NodeUpdateSource,
  { kind: 'github-releases' }
>;

const GithubReleaseAssetSchema = z.object({
  name: z.string().min(1),
  browser_download_url: z.url({ protocol: /^https?$/ }).max(2048),
  size: z.number().int().nonnegative().optional(),
});

const GithubLatestReleaseSchema = z.object({
  tag_name: z.string().min(1),
  assets: z.array(GithubReleaseAssetSchema),
});

export interface VerifiedGithubReleaseHead {
  readonly repository: string;
  readonly tagName: string;
  readonly version: string;
  readonly archiveName: string;
  readonly archiveSha256: string;
  readonly archiveUrl: URL;
  readonly archiveBytes: number | null;
  readonly metadataBytes: number;
  readonly keyRing?: {
    readonly version: number;
    readonly ringSha256: string;
    readonly rootKeyFingerprint: string;
    readonly verifiedKeyId: string;
  };
}

async function resolveGithubReleaseRootPublicKeyPem(
  rootPublicKeyFile?: string,
): Promise<string | null> {
  if (!rootPublicKeyFile) return DEFAULT_GITHUB_RELEASE_ROOT_PUBLIC_KEY_PEM;
  try {
    return await readBoundedRegularFile(rootPublicKeyFile, PUBLIC_KEY_MAX_BYTES);
  } catch (error) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-public-key',
      cause: error,
    });
  }
}

/** Parse a verified `SHA256SUMS` file and reject unsafe filenames or conflicting duplicates. */
export function parseSignedSha256Sums(sumsText: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const rawLine of sumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = SHA256_LINE_PATTERN.exec(line);
    if (!match?.[1] || !match[2]) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'invalid-checksums',
      });
    }
    const digest = match[1];
    const name = match[2];
    if (name.includes('/') || name.includes('\\') || name.includes('..')) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'invalid-checksums',
      });
    }
    const previous = entries.get(name);
    if (previous !== undefined && previous !== digest) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'invalid-checksums',
      });
    }
    entries.set(name, digest);
  }
  return entries;
}

/** Parse and validate an Ed25519 SPKI public key PEM before trusting any signature against it. */
export function assertEd25519PublicKeyPem(pem: string): KeyObject {
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new Error(`expected ed25519 key, got ${key.asymmetricKeyType ?? 'unknown'}`);
    }
    return key;
  } catch (error) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-public-key',
      cause: error,
    });
  }
}

/** Resolve the trusted Ed25519 public key for public GitHub Releases verification. */
export async function resolveGithubReleasePublicKeyPem(
  publicKeyFile?: string,
): Promise<string> {
  const pem = publicKeyFile
    ? await readBoundedRegularFile(publicKeyFile, PUBLIC_KEY_MAX_BYTES)
    : DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM;
  assertEd25519PublicKeyPem(pem);
  return pem;
}

/** Verify the Ed25519 signature of `SHA256SUMS` before trusting any listed checksum. */
export function verifyGithubReleaseChecksums(input: {
  sumsBytes: Uint8Array;
  signatureBytes: Uint8Array;
  publicKeyPem: string;
}): Map<string, string> {
  let valid = false;
  try {
    valid = verify(
      null,
      input.sumsBytes,
      createPublicKey(input.publicKeyPem),
      input.signatureBytes,
    );
  } catch (error) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-signature',
      cause: error,
    });
  }
  if (!valid) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-signature',
    });
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(input.sumsBytes);
  return parseSignedSha256Sums(text);
}

export function normalizeGithubRepository(repository: string): string {
  const trimmed = repository.trim();
  if (!GITHUB_REPOSITORY_PATTERN.test(trimmed)) {
    throw new Error(
      `node-update-source-invalid-repository: expected owner/name, got ${trimmed}`,
    );
  }
  return trimmed;
}

/**
 * Fetch the latest GitHub Release metadata, or that of `version` when one is named, and verify
 * `SHA256SUMS` against `SHA256SUMS.sig` using the trusted Ed25519 public key. Does not download
 * the release archive.
 */
export async function readGithubReleaseHead(input: {
  source: GithubReleasesNodeUpdateSource;
  /** A release other than the latest: its tag `v<version>` is read and must carry that version. */
  version?: string;
  /** Explicit in-memory Ed25519 public key PEM overriding default/key-ring lookup. */
  publicKeyPem?: string;
  /** Optional GitHub API bearer token sent only to the initial API origin to avoid shared-runner rate limits. */
  bearerToken?: string;
  stateRoot?: string;
  now?: Date;
  signal?: AbortSignal;
}): Promise<VerifiedGithubReleaseHead> {
  input.signal?.throwIfAborted();
  const repository = normalizeGithubRepository(input.source.repository);
  const apiBase = nodeUpdateHttpBase(
    input.source.apiBaseUrl ?? DEFAULT_GITHUB_RELEASES_API_BASE,
  );
  const allowLoopbackHttp = apiBase.protocol === 'http:';
  const deadline = AbortSignal.timeout(
    input.source.timeoutMs ?? NODE_UPDATE_TRANSFER_TIMEOUT_MS,
  );
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  try {
    const floor = input.stateRoot ? await readReleaseKeyRingFloor(input.stateRoot) : null;
    if (
      floor !== null &&
      (input.source.publicKeyFile !== undefined || input.publicKeyPem !== undefined)
    ) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'key-ring-downgrade-refused',
        cause: new Error(
          'cannot override a latched release key-ring floor with a static publicKeyFile',
        ),
      });
    }
    const metadataBytes = await fetchBoundedWithRedirects({
      url: new URL(
        input.version === undefined
          ? `repos/${repository}/releases/latest`
          : `repos/${repository}/releases/tags/v${input.version}`,
        apiBase,
      ),
      maxBytes: NODE_UPDATE_METADATA_MAX_BYTES,
      allowLoopbackHttp,
      accept: 'application/vnd.github+json',
      ...(input.bearerToken ? { sameOriginBearerToken: input.bearerToken } : {}),
      signal,
    });
    let release: z.infer<typeof GithubLatestReleaseSchema>;
    try {
      release = GithubLatestReleaseSchema.parse(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(metadataBytes)),
      );
    } catch (error) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'invalid-release-metadata',
        cause: error,
      });
    }
    const rawVersion = release.tag_name.startsWith('v')
      ? release.tag_name.slice(1)
      : release.tag_name;
    const parsedVersion = ReleaseVersionSchema.safeParse(rawVersion);
    if (!parsedVersion.success) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'invalid-release-metadata',
        cause: parsedVersion.error,
      });
    }
    const version = parsedVersion.data;
    if (input.version !== undefined && version !== input.version)
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'invalid-release-metadata',
        cause: new Error(`release ${release.tag_name} answered for v${input.version}`),
      });
    const archiveName = packageArchiveName(DEVKIT_PACKAGE_NAME, version);
    const assetByName = new Map(release.assets.map((asset) => [asset.name, asset]));
    const sumsAsset = assetByName.get('SHA256SUMS');
    const sigAsset = assetByName.get('SHA256SUMS.sig');
    const archiveAsset = assetByName.get(archiveName);
    if (!sumsAsset || !sigAsset || !archiveAsset) {
      throw new NodeUpdateRefusal('source-missing', {
        cause: new Error(
          `release ${release.tag_name} is missing required signed assets (SHA256SUMS, SHA256SUMS.sig, ${archiveName})`,
        ),
      });
    }

    const keyRingAsset = assetByName.get(RELEASE_KEYS_FILE);
    const keyRingSigAsset = assetByName.get(RELEASE_KEYS_SIG_FILE);
    if (Boolean(keyRingAsset) !== Boolean(keyRingSigAsset)) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'invalid-key-ring',
        cause: new Error(
          `release ${release.tag_name} carries only one half of ${RELEASE_KEYS_FILE} / ${RELEASE_KEYS_SIG_FILE}`,
        ),
      });
    }
    const requireKeyRing = input.source.rootPublicKeyFile !== undefined || floor !== null;
    if (requireKeyRing && (!keyRingAsset || !keyRingSigAsset)) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: floor !== null ? 'key-ring-downgrade-refused' : 'key-ring-missing',
        cause: new Error(
          `release ${release.tag_name} is missing required ${RELEASE_KEYS_FILE} and ${RELEASE_KEYS_SIG_FILE}`,
        ),
      });
    }

    const [sumsBytes, signatureBytes] = await Promise.all([
      fetchBoundedWithRedirects({
        url: new URL(sumsAsset.browser_download_url),
        maxBytes: NODE_UPDATE_METADATA_MAX_BYTES,
        allowLoopbackHttp,
        signal,
      }),
      fetchBoundedWithRedirects({
        url: new URL(sigAsset.browser_download_url),
        maxBytes: SIGNATURE_MAX_BYTES,
        allowLoopbackHttp,
        signal,
      }),
    ]);

    let extraMetadataBytes = 0;
    let checksums: Map<string, string>;
    let keyRingResult: VerifiedGithubReleaseHead['keyRing'];

    if (
      keyRingAsset &&
      keyRingSigAsset &&
      input.source.publicKeyFile === undefined &&
      input.publicKeyPem === undefined
    ) {
      const rootPublicKeyPem = await resolveGithubReleaseRootPublicKeyPem(
        input.source.rootPublicKeyFile,
      );
      if (rootPublicKeyPem === null) {
        if (requireKeyRing) {
          throw new NodeUpdateRefusal('source-verification', {
            qualifier: 'root-public-key-required',
          });
        }
        const publicKeyPem = await resolveGithubReleasePublicKeyPem();
        checksums = verifyGithubReleaseChecksums({
          sumsBytes,
          signatureBytes,
          publicKeyPem,
        });
      } else {
        const [ringBytes, ringSigBytes] = await Promise.all([
          fetchBoundedWithRedirects({
            url: new URL(keyRingAsset.browser_download_url),
            maxBytes: NODE_UPDATE_METADATA_MAX_BYTES,
            allowLoopbackHttp,
            signal,
          }),
          fetchBoundedWithRedirects({
            url: new URL(keyRingSigAsset.browser_download_url),
            maxBytes: SIGNATURE_MAX_BYTES,
            allowLoopbackHttp,
            signal,
          }),
        ]);
        extraMetadataBytes = ringBytes.byteLength + ringSigBytes.byteLength;
        const verifiedRing = verifySignedReleaseKeyRing({
          ringBytes,
          signatureBytes: ringSigBytes,
          rootPublicKeyPem,
          repository,
          ...(input.now ? { now: input.now } : {}),
          floor,
        });
        const matched = selectVerifiedReleaseSigningKey({
          sumsBytes,
          signatureBytes,
          verifiedRing,
          ...(input.now ? { now: input.now } : {}),
        });
        checksums = parseSignedSha256Sums(
          new TextDecoder('utf-8', { fatal: true }).decode(sumsBytes),
        );
        keyRingResult = {
          version: verifiedRing.ring.version,
          ringSha256: verifiedRing.ringSha256,
          rootKeyFingerprint: verifiedRing.rootKeyFingerprint,
          verifiedKeyId: matched.keyId,
        };
      }
    } else {
      let publicKeyPem: string;
      if (input.publicKeyPem !== undefined) {
        assertEd25519PublicKeyPem(input.publicKeyPem);
        publicKeyPem = input.publicKeyPem;
      } else {
        publicKeyPem = await resolveGithubReleasePublicKeyPem(input.source.publicKeyFile);
      }
      checksums = verifyGithubReleaseChecksums({
        sumsBytes,
        signatureBytes,
        publicKeyPem,
      });
    }

    const archiveSha256 = checksums.get(archiveName);
    if (!archiveSha256) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'invalid-checksums',
        cause: new Error(`${archiveName} is not listed in signed SHA256SUMS`),
      });
    }
    const archiveUrl = assertAllowedFetchUrl(
      new URL(archiveAsset.browser_download_url),
      allowLoopbackHttp,
    );
    return {
      repository,
      tagName: release.tag_name,
      version,
      archiveName,
      archiveSha256,
      archiveUrl,
      archiveBytes: archiveAsset.size ?? null,
      metadataBytes:
        metadataBytes.byteLength +
        sumsBytes.byteLength +
        signatureBytes.byteLength +
        extraMetadataBytes,
      ...(keyRingResult ? { keyRing: keyRingResult } : {}),
    };
  } catch (error) {
    if (deadline.aborted && !input.signal?.aborted) {
      throw new NodeUpdateRefusal('transfer-timeout', { cause: error });
    }
    throw error;
  }
}

/**
 * Download the signed release archive into `destination` and verify its SHA-256 against the
 * Ed25519-verified `SHA256SUMS` digest before writing it.
 */
export async function materializeGithubReleaseSuite(input: {
  source: GithubReleasesNodeUpdateSource;
  head: VerifiedGithubReleaseHead;
  destination: string;
  signal?: AbortSignal;
}): Promise<{ bytes: number; archivePath: string }> {
  input.signal?.throwIfAborted();
  const maxBytes = input.source.maxBytes ?? 512 * 1024 ** 2;
  if (input.head.archiveBytes !== null && input.head.archiveBytes > maxBytes) {
    throw new NodeUpdateRefusal('transfer-budget-exceeded');
  }
  const allowLoopbackHttp =
    input.source.apiBaseUrl !== undefined &&
    nodeUpdateHttpBase(input.source.apiBaseUrl).protocol === 'http:';
  const deadline = AbortSignal.timeout(
    input.source.timeoutMs ?? NODE_UPDATE_TRANSFER_TIMEOUT_MS,
  );
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  try {
    const archiveBytes = await fetchBoundedWithRedirects({
      url: input.head.archiveUrl,
      maxBytes,
      allowLoopbackHttp,
      signal,
    });
    const actualSha256 = sha256Hex(archiveBytes);
    if (actualSha256 !== input.head.archiveSha256) {
      throw new NodeUpdateRefusal('source-verification', {
        qualifier: 'checksum-mismatch',
        cause: new Error(
          `${input.head.archiveName} sha256 mismatch: expected ${input.head.archiveSha256}, got ${actualSha256}`,
        ),
      });
    }
    await mkdir(input.destination, { recursive: true });
    const archivePath = path.join(input.destination, input.head.archiveName);
    await writeFile(archivePath, archiveBytes);
    return { bytes: archiveBytes.byteLength, archivePath };
  } catch (error) {
    if (deadline.aborted && !input.signal?.aborted) {
      throw new NodeUpdateRefusal('transfer-timeout', { cause: error });
    }
    throw error;
  }
}
