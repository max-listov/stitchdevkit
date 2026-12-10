import { z } from 'zod';
import type { SignedTarballDependency } from '../../quality/src/passport-rules-schema.ts';
import { NodeUpdateRefusal } from '../../release/src/node/update/refusal.ts';
import { DEFAULT_GITHUB_RELEASES_API_BASE } from '../../release/src/node/update/source-github-releases.ts';
import {
  assertAllowedFetchUrl,
  fetchBoundedWithRedirects,
} from '../../release/src/node/update/source-github-releases-http.ts';
import {
  assertEd25519PublicKeyPem,
  verifyGithubReleaseChecksums,
} from '../../release/src/node/update/source-github-releases-signature.ts';
import { nodeUpdateHttpBase } from '../../release/src/node/update/source-http.ts';
import { NODE_UPDATE_METADATA_MAX_BYTES } from '../../release/src/node/update/source-metadata.ts';
import { sha256Hex } from '../canonical-json.ts';
import { compareSemanticVersions } from '../semantic-version.ts';
import { isStableSemanticVersion } from './stable-registry.ts';
import { DepsTarballRefusal, extractTarballAssetVersion } from './tarball-spec.ts';

const SIGNATURE_MAX_BYTES = 4 * 1024;
const MAX_TARBALL_BYTES = 512 * 1024 ** 2;
const TARBALL_TRANSFER_TIMEOUT_MS = 120_000;
const RELEASES_PAGE_SIZE = 30;
const CHECKSUMS_ASSET = 'SHA256SUMS';
const SIGNATURE_ASSET = 'SHA256SUMS.sig';

const GithubReleaseAssetSchema = z.object({
  name: z.string().min(1),
  browser_download_url: z.url({ protocol: /^https?$/ }).max(2048),
  size: z.number().int().nonnegative().optional(),
});
type GithubReleaseAsset = z.infer<typeof GithubReleaseAssetSchema>;

const GithubReleaseSchema = z.object({
  tag_name: z.string().min(1),
  draft: z.boolean().optional(),
  prerelease: z.boolean().optional(),
  assets: z.array(GithubReleaseAssetSchema),
});
type GithubRelease = z.infer<typeof GithubReleaseSchema>;

/** A verified stable release head: `SHA256SUMS` + `SHA256SUMS.sig` already passed Ed25519 verification. */
export interface VerifiedTarballReleaseHead {
  readonly repository: string;
  readonly tagName: string;
  readonly version: string;
  readonly assetName: string;
  readonly assetSha256: string;
  readonly assetUrl: URL;
  readonly assetBytes: number | null;
}

export type SignedTarballReleaseHeadResult =
  | { readonly kind: 'found'; readonly release: VerifiedTarballReleaseHead }
  | { readonly kind: 'no-stable-release'; readonly reason: string };

function mapReleaseVerificationError(
  error: unknown,
  context: {
    readonly packageName: string;
    readonly repository: string;
    readonly tag?: string;
  },
): never {
  if (error instanceof DepsTarballRefusal) throw error;
  const where =
    context.tag === undefined
      ? `${context.packageName} (${context.repository})`
      : `${context.packageName} (${context.repository} ${context.tag})`;
  if (error instanceof NodeUpdateRefusal) {
    if (error.code === 'source-verification' && error.qualifier === 'invalid-signature') {
      throw new DepsTarballRefusal(
        'deps-tarball-signature-invalid',
        `Ed25519 signature verification failed for ${CHECKSUMS_ASSET} of ${where}`,
        { cause: error },
      );
    }
    if (error.code === 'source-verification' && error.qualifier === 'invalid-checksums') {
      throw new DepsTarballRefusal(
        'deps-tarball-checksums-invalid',
        `${CHECKSUMS_ASSET} of ${where} is malformed or contains unsafe filenames`,
        { cause: error },
      );
    }
    if (
      error.code === 'source-verification' &&
      error.qualifier === 'invalid-public-key'
    ) {
      throw new DepsTarballRefusal(
        'deps-tarball-public-key-invalid',
        `${where} public key is not a valid Ed25519 SPKI PEM`,
        { cause: error },
      );
    }
    throw new DepsTarballRefusal(
      'deps-tarball-release-unavailable',
      `failed to fetch signed release for ${where}`,
      { cause: error },
    );
  }
  throw new DepsTarballRefusal(
    'deps-tarball-release-unavailable',
    `failed to fetch signed release for ${where}`,
    { cause: error },
  );
}

interface StableReleaseCandidate {
  readonly release: GithubRelease;
  readonly asset: GithubReleaseAsset;
  readonly version: string;
}

function selectStableCandidate(
  release: GithubRelease,
  source: SignedTarballDependency,
): StableReleaseCandidate | null {
  if (release.draft === true || release.prerelease === true) return null;
  if (source.tagPrefix !== undefined && !release.tag_name.startsWith(source.tagPrefix)) {
    return null;
  }
  const matching: StableReleaseCandidate[] = [];
  for (const asset of release.assets) {
    const version = extractTarballAssetVersion(source.asset, asset.name);
    if (version !== null && isStableSemanticVersion(version)) {
      matching.push({ release, asset, version });
    }
  }
  if (matching.length === 0) return null;
  matching.sort((left, right) => compareSemanticVersions(right.version, left.version));
  return matching[0] ?? null;
}

function tokenForUrl(
  url: URL,
  apiBase: URL,
  bearerToken: string | undefined,
): { sameOriginBearerToken?: string } {
  return bearerToken !== undefined && url.origin === apiBase.origin
    ? { sameOriginBearerToken: bearerToken }
    : {};
}

async function fetchReleaseJson(input: {
  readonly url: URL;
  readonly apiBase: URL;
  readonly allowLoopbackHttp: boolean;
  readonly bearerToken?: string;
  readonly signal: AbortSignal;
}): Promise<unknown> {
  const bytes = await fetchBoundedWithRedirects({
    url: input.url,
    maxBytes: NODE_UPDATE_METADATA_MAX_BYTES,
    allowLoopbackHttp: input.allowLoopbackHttp,
    accept: 'application/vnd.github+json',
    ...tokenForUrl(input.url, input.apiBase, input.bearerToken),
    signal: input.signal,
  });
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

async function selectLatestStableRelease(input: {
  readonly packageName: string;
  readonly source: SignedTarballDependency;
  readonly apiBase: URL;
  readonly allowLoopbackHttp: boolean;
  readonly bearerToken?: string;
  readonly signal: AbortSignal;
}): Promise<
  | { readonly kind: 'selected'; readonly candidate: StableReleaseCandidate }
  | { readonly kind: 'none'; readonly reason: string }
> {
  const { source, apiBase, allowLoopbackHttp, bearerToken, signal } = input;
  if (source.tagPrefix === undefined) {
    try {
      const latestJson = await fetchReleaseJson({
        url: new URL(`repos/${source.repository}/releases/latest`, apiBase),
        apiBase,
        allowLoopbackHttp,
        ...(bearerToken !== undefined ? { bearerToken } : {}),
        signal,
      });
      const parsedLatest = GithubReleaseSchema.parse(latestJson);
      const selected = selectStableCandidate(parsedLatest, source);
      if (selected !== null) return { kind: 'selected', candidate: selected };
    } catch (error) {
      if (!(error instanceof NodeUpdateRefusal && error.code === 'source-missing')) {
        mapReleaseVerificationError(error, {
          packageName: input.packageName,
          repository: source.repository,
        });
      }
    }
  }

  let listed: GithubRelease[];
  try {
    const listJson = await fetchReleaseJson({
      url: new URL(
        `repos/${source.repository}/releases?per_page=${RELEASES_PAGE_SIZE}`,
        apiBase,
      ),
      apiBase,
      allowLoopbackHttp,
      ...(bearerToken !== undefined ? { bearerToken } : {}),
      signal,
    });
    listed = z.array(GithubReleaseSchema).parse(listJson);
  } catch (error) {
    mapReleaseVerificationError(error, {
      packageName: input.packageName,
      repository: source.repository,
    });
  }

  const candidates = listed
    .map((release) => selectStableCandidate(release, source))
    .filter((candidate): candidate is StableReleaseCandidate => candidate !== null)
    .sort((left, right) => compareSemanticVersions(right.version, left.version));
  const best = candidates[0];
  if (best !== undefined) return { kind: 'selected', candidate: best };

  const nonMatchingTags = listed
    .filter(
      (release) =>
        release.draft !== true &&
        (source.tagPrefix === undefined || release.tag_name.startsWith(source.tagPrefix)),
    )
    .map((release) => release.tag_name);
  const detail =
    nonMatchingTags.length > 0
      ? ` (only non-stable or non-matching releases found: ${nonMatchingTags.slice(0, 3).join(', ')})`
      : '';
  return {
    kind: 'none',
    reason: `no stable release in ${source.repository} carries an asset matching ${source.asset}${detail}`,
  };
}

/**
 * Find the highest stable (non-draft, non-prerelease) GitHub Release matching `source.asset` and
 * verify `SHA256SUMS` against `SHA256SUMS.sig` under `publicKeyPem` before trusting any digest.
 * Does not download the tarball archive itself.
 */
export async function fetchSignedTarballReleaseHead(input: {
  readonly packageName: string;
  readonly source: SignedTarballDependency;
  readonly publicKeyPem: string;
  readonly githubApiBaseUrl?: string;
  readonly bearerToken?: string;
  readonly signal?: AbortSignal;
}): Promise<SignedTarballReleaseHeadResult> {
  input.signal?.throwIfAborted();
  try {
    assertEd25519PublicKeyPem(input.publicKeyPem);
  } catch (cause) {
    throw new DepsTarballRefusal(
      'deps-tarball-public-key-invalid',
      `${input.packageName} public key is not a valid Ed25519 SPKI PEM`,
      { cause },
    );
  }

  let apiBase: URL;
  try {
    apiBase = nodeUpdateHttpBase(
      input.githubApiBaseUrl ?? DEFAULT_GITHUB_RELEASES_API_BASE,
    );
  } catch (cause) {
    throw new DepsTarballRefusal(
      'deps-tarball-release-unavailable',
      `${input.packageName} GitHub API base URL is invalid`,
      { cause },
    );
  }
  const allowLoopbackHttp = apiBase.protocol === 'http:';
  const deadline = AbortSignal.timeout(TARBALL_TRANSFER_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;

  const selection = await selectLatestStableRelease({
    packageName: input.packageName,
    source: input.source,
    apiBase,
    allowLoopbackHttp,
    ...(input.bearerToken !== undefined ? { bearerToken: input.bearerToken } : {}),
    signal,
  });
  if (selection.kind === 'none') {
    return { kind: 'no-stable-release', reason: selection.reason };
  }

  const { release, asset, version } = selection.candidate;
  const assetByName = new Map(release.assets.map((entry) => [entry.name, entry]));
  const sumsAsset = assetByName.get(CHECKSUMS_ASSET);
  const sigAsset = assetByName.get(SIGNATURE_ASSET);
  if (sumsAsset === undefined || sigAsset === undefined) {
    throw new DepsTarballRefusal(
      'deps-tarball-signature-missing',
      `${input.packageName} release ${release.tag_name} in ${input.source.repository} is missing ${CHECKSUMS_ASSET} or ${SIGNATURE_ASSET}`,
    );
  }

  let checksums: Map<string, string>;
  let assetUrl: URL;
  try {
    const sumsUrl = new URL(sumsAsset.browser_download_url);
    const sigUrl = new URL(sigAsset.browser_download_url);
    const [sumsBytes, signatureBytes] = await Promise.all([
      fetchBoundedWithRedirects({
        url: sumsUrl,
        maxBytes: NODE_UPDATE_METADATA_MAX_BYTES,
        allowLoopbackHttp,
        ...tokenForUrl(sumsUrl, apiBase, input.bearerToken),
        signal,
      }),
      fetchBoundedWithRedirects({
        url: sigUrl,
        maxBytes: SIGNATURE_MAX_BYTES,
        allowLoopbackHttp,
        ...tokenForUrl(sigUrl, apiBase, input.bearerToken),
        signal,
      }),
    ]);
    checksums = verifyGithubReleaseChecksums({
      sumsBytes,
      signatureBytes,
      publicKeyPem: input.publicKeyPem,
    });
    assetUrl = assertAllowedFetchUrl(
      new URL(asset.browser_download_url),
      allowLoopbackHttp,
    );
  } catch (error) {
    mapReleaseVerificationError(error, {
      packageName: input.packageName,
      repository: input.source.repository,
      tag: release.tag_name,
    });
  }

  const assetSha256 = checksums.get(asset.name);
  if (assetSha256 === undefined) {
    throw new DepsTarballRefusal(
      'deps-tarball-checksum-missing',
      `${asset.name} is not listed in signed ${CHECKSUMS_ASSET} of ${input.source.repository} ${release.tag_name}`,
    );
  }

  return {
    kind: 'found',
    release: {
      repository: input.source.repository,
      tagName: release.tag_name,
      version,
      assetName: asset.name,
      assetSha256,
      assetUrl,
      assetBytes: asset.size ?? null,
    },
  };
}

/**
 * Download the release tarball archive in memory and verify its SHA-256 against the
 * Ed25519-verified digest from `SHA256SUMS` before anything touches the working tree.
 */
export async function downloadVerifiedTarballArchive(input: {
  readonly packageName: string;
  readonly head: VerifiedTarballReleaseHead;
  readonly githubApiBaseUrl?: string;
  readonly bearerToken?: string;
  readonly signal?: AbortSignal;
}): Promise<Uint8Array> {
  input.signal?.throwIfAborted();
  if (input.head.assetBytes !== null && input.head.assetBytes > MAX_TARBALL_BYTES) {
    throw new DepsTarballRefusal(
      'deps-tarball-release-unavailable',
      `${input.head.assetName} (${input.head.assetBytes} bytes) exceeds ${MAX_TARBALL_BYTES} byte limit`,
    );
  }
  const apiBase = nodeUpdateHttpBase(
    input.githubApiBaseUrl ?? DEFAULT_GITHUB_RELEASES_API_BASE,
  );
  const allowLoopbackHttp = apiBase.protocol === 'http:';
  const deadline = AbortSignal.timeout(TARBALL_TRANSFER_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;

  let bytes: Uint8Array;
  try {
    bytes = await fetchBoundedWithRedirects({
      url: input.head.assetUrl,
      maxBytes: MAX_TARBALL_BYTES,
      allowLoopbackHttp,
      ...tokenForUrl(input.head.assetUrl, apiBase, input.bearerToken),
      signal,
    });
  } catch (error) {
    mapReleaseVerificationError(error, {
      packageName: input.packageName,
      repository: input.head.repository,
      tag: input.head.tagName,
    });
  }

  const actualSha256 = sha256Hex(bytes);
  if (actualSha256 !== input.head.assetSha256) {
    throw new DepsTarballRefusal(
      'deps-tarball-checksum-mismatch',
      `${input.head.assetName} from ${input.head.repository} ${input.head.tagName} has sha256 ${actualSha256}, expected signed ${input.head.assetSha256}`,
    );
  }
  return bytes;
}
