import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { readBoundedRegularFile } from '../../../../src/bounded-file.ts';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { DEVKIT_PACKAGE_NAME, packageArchiveName } from '../../../../src/index.ts';
import { ReleaseVersionSchema } from '../../../../src/release-version.ts';
import {
  hostTrafficSwitchArchitecture,
  type TrafficSwitchAsset,
  trafficSwitchAssetName,
} from '../../traffic-switch/node-install.ts';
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
import {
  assertEd25519PublicKeyPem,
  parseSignedSha256Sums,
  verifyGithubReleaseChecksums,
} from './source-github-releases-signature.ts';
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
  /** The node's traffic switch for this machine, when the signed release lists one for it. */
  readonly trafficSwitch?: {
    readonly name: string;
    readonly sha256: string;
    readonly url: URL;
    readonly bytes: number | null;
  };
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

/** Resolve the trusted Ed25519 public key for public GitHub Releases verification. */
async function resolveGithubReleasePublicKeyPem(publicKeyFile?: string): Promise<string> {
  const pem = publicKeyFile
    ? await readBoundedRegularFile(publicKeyFile, PUBLIC_KEY_MAX_BYTES)
    : DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM;
  assertEd25519PublicKeyPem(pem);
  return pem;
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
    const switchArch =
      process.platform === 'linux' ? hostTrafficSwitchArchitecture() : null;
    const switchName =
      switchArch === null ? null : trafficSwitchAssetName(version, switchArch);
    const switchAsset = switchName === null ? undefined : assetByName.get(switchName);
    const switchSha256 = switchName === null ? undefined : checksums.get(switchName);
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
      ...(switchName !== null && switchAsset !== undefined && switchSha256 !== undefined
        ? {
            trafficSwitch: {
              name: switchName,
              sha256: switchSha256,
              url: assertAllowedFetchUrl(
                new URL(switchAsset.browser_download_url),
                allowLoopbackHttp,
              ),
              bytes: switchAsset.size ?? null,
            },
          }
        : {}),
    };
  } catch (error) {
    if (deadline.aborted && !input.signal?.aborted) {
      throw new NodeUpdateRefusal('transfer-timeout', { cause: error });
    }
    throw error;
  }
}

/** An asset of the signed release, downloaded and refused unless its SHA-256 is the signed one. */
async function downloadSignedAsset(input: {
  name: string;
  url: URL;
  sha256: string;
  maxBytes: number;
  allowLoopbackHttp: boolean;
  signal: AbortSignal;
}): Promise<Uint8Array> {
  const bytes = await fetchBoundedWithRedirects({
    url: input.url,
    maxBytes: input.maxBytes,
    allowLoopbackHttp: input.allowLoopbackHttp,
    signal: input.signal,
  });
  const actual = sha256Hex(bytes);
  if (actual !== input.sha256)
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'checksum-mismatch',
      cause: new Error(
        `${input.name} sha256 mismatch: expected ${input.sha256}, got ${actual}`,
      ),
    });
  return bytes;
}

/**
 * The switch binary the signed release lists for this machine, downloaded beside the archive and
 * checked against its signed digest; the installer checks it again before it installs it.
 */
async function materializeTrafficSwitch(input: {
  head: VerifiedGithubReleaseHead;
  destination: string;
  maxBytes: number;
  allowLoopbackHttp: boolean;
  signal: AbortSignal;
}): Promise<{ asset: TrafficSwitchAsset; bytes: number } | null> {
  const listed = input.head.trafficSwitch;
  if (listed === undefined) return null;
  const bytes = await downloadSignedAsset({
    name: listed.name,
    url: listed.url,
    sha256: listed.sha256,
    maxBytes: input.maxBytes,
    allowLoopbackHttp: input.allowLoopbackHttp,
    signal: input.signal,
  });
  const file = path.join(input.destination, listed.name);
  await writeFileAtomic(file, bytes, { mode: 0o755 });
  return {
    asset: { path: file, sha256: listed.sha256, version: input.head.version },
    bytes: bytes.byteLength,
  };
}

async function withGithubReleaseTransfer<T>(
  input: { source: GithubReleasesNodeUpdateSource; signal?: AbortSignal },
  work: (context: {
    maxBytes: number;
    allowLoopbackHttp: boolean;
    signal: AbortSignal;
  }) => Promise<T>,
): Promise<T> {
  input.signal?.throwIfAborted();
  const maxBytes = input.source.maxBytes ?? 512 * 1024 ** 2;
  const allowLoopbackHttp =
    input.source.apiBaseUrl !== undefined &&
    nodeUpdateHttpBase(input.source.apiBaseUrl).protocol === 'http:';
  const deadline = AbortSignal.timeout(
    input.source.timeoutMs ?? NODE_UPDATE_TRANSFER_TIMEOUT_MS,
  );
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  try {
    return await work({ maxBytes, allowLoopbackHttp, signal });
  } catch (error) {
    if (deadline.aborted && !input.signal?.aborted) {
      throw new NodeUpdateRefusal('transfer-timeout', { cause: error });
    }
    throw error;
  }
}

/**
 * Download only the signed traffic-switch binary for this machine into `destination` and verify
 * its SHA-256 against the Ed25519-verified `SHA256SUMS` digest. Returns `null` when the release
 * lists no switch binary for this machine.
 */
export async function materializeGithubReleaseTrafficSwitch(input: {
  source: GithubReleasesNodeUpdateSource;
  head: VerifiedGithubReleaseHead;
  destination: string;
  signal?: AbortSignal;
}): Promise<{ asset: TrafficSwitchAsset; bytes: number } | null> {
  const listed = input.head.trafficSwitch;
  if (listed === undefined) {
    input.signal?.throwIfAborted();
    return null;
  }
  return withGithubReleaseTransfer(
    input,
    async ({ maxBytes, allowLoopbackHttp, signal }) => {
      if (listed.bytes !== null && listed.bytes > maxBytes) {
        throw new NodeUpdateRefusal('transfer-budget-exceeded');
      }
      await mkdir(input.destination, { recursive: true });
      return materializeTrafficSwitch({
        head: input.head,
        destination: input.destination,
        maxBytes,
        allowLoopbackHttp,
        signal,
      });
    },
  );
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
}): Promise<{
  bytes: number;
  archivePath: string;
  trafficSwitch: TrafficSwitchAsset | null;
}> {
  return withGithubReleaseTransfer(
    input,
    async ({ maxBytes, allowLoopbackHttp, signal }) => {
      if (input.head.archiveBytes !== null && input.head.archiveBytes > maxBytes) {
        throw new NodeUpdateRefusal('transfer-budget-exceeded');
      }
      const archiveBytes = await downloadSignedAsset({
        name: input.head.archiveName,
        url: input.head.archiveUrl,
        sha256: input.head.archiveSha256,
        maxBytes,
        allowLoopbackHttp,
        signal,
      });
      await mkdir(input.destination, { recursive: true });
      const archivePath = path.join(input.destination, input.head.archiveName);
      await writeFile(archivePath, archiveBytes);
      const trafficSwitch = await materializeTrafficSwitch({
        head: input.head,
        destination: input.destination,
        maxBytes,
        allowLoopbackHttp,
        signal,
      });
      return {
        bytes: archiveBytes.byteLength + (trafficSwitch?.bytes ?? 0),
        archivePath,
        trafficSwitch: trafficSwitch?.asset ?? null,
      };
    },
  );
}
