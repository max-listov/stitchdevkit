import { createPublicKey, verify } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile } from '../../../../src/bounded-file.ts';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { DEVKIT_PACKAGE_NAME, packageArchiveName } from '../../../../src/index.ts';
import { ReleaseVersionSchema } from '../../../../src/release-version.ts';
import { NODE_UPDATE_TRANSFER_TIMEOUT_MS, type NodeUpdateSource } from './contract.ts';
import { NodeUpdateRefusal } from './refusal.ts';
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
const MAX_REDIRECTS = 5;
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
}

function isLoopbackHost(hostname: string): boolean {
  return ['127.0.0.1', '[::1]', 'localhost'].includes(hostname);
}

function assertAllowedFetchUrl(url: URL, allowLoopbackHttp: boolean): URL {
  if (url.username || url.password) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'unsafe-url',
      cause: new Error(`refusing URL with credentials: ${url.origin}${url.pathname}`),
    });
  }
  if (url.protocol === 'https:') return url;
  if (allowLoopbackHttp && url.protocol === 'http:' && isLoopbackHost(url.hostname)) {
    return url;
  }
  throw new NodeUpdateRefusal('source-verification', {
    qualifier: 'insecure-transport',
    cause: new Error(`refusing non-HTTPS release URL: ${url.href}`),
  });
}

async function fetchBoundedWithRedirects(input: {
  url: URL;
  maxBytes: number;
  allowLoopbackHttp: boolean;
  accept?: string;
  signal: AbortSignal;
}): Promise<Uint8Array> {
  let current = assertAllowedFetchUrl(input.url, input.allowLoopbackHttp);
  let response: Response | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    try {
      response = await fetch(current, {
        signal: input.signal,
        redirect: 'manual',
        headers: {
          'User-Agent': 'stitchdevkit-node-update',
          ...(input.accept ? { Accept: input.accept } : {}),
        },
      });
    } catch (error) {
      if (input.signal.aborted) throw error;
      throw new NodeUpdateRefusal('source-read-failed', { cause: error });
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || hop === MAX_REDIRECTS) {
        throw new NodeUpdateRefusal('source-read-failed', {
          cause: new Error(`redirect refused or limit exceeded for ${current.href}`),
        });
      }
      current = assertAllowedFetchUrl(
        new URL(location, current),
        input.allowLoopbackHttp && current.protocol === 'http:',
      );
      continue;
    }
    break;
  }
  if (!response) throw new NodeUpdateRefusal('source-read-failed');
  if (response.status === 404) {
    await response.body?.cancel();
    throw new NodeUpdateRefusal('source-missing', {
      cause: new Error(`${current.href} answered 404`),
    });
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new NodeUpdateRefusal('source-read-failed', {
      cause: new Error(`${current.href} answered ${response.status}`),
    });
  }
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (declared > input.maxBytes) {
    await response.body.cancel();
    throw new NodeUpdateRefusal('transfer-budget-exceeded');
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    input.signal.throwIfAborted();
    bytes += chunk.byteLength;
    if (bytes > input.maxBytes) {
      await response.body.cancel();
      throw new NodeUpdateRefusal('transfer-budget-exceeded');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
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

/** Resolve the trusted Ed25519 public key for public GitHub Releases verification. */
export async function resolveGithubReleasePublicKeyPem(
  publicKeyFile?: string,
): Promise<string> {
  const pem = publicKeyFile
    ? await readBoundedRegularFile(publicKeyFile, PUBLIC_KEY_MAX_BYTES)
    : DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM;
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new Error(`expected ed25519 key, got ${key.asymmetricKeyType ?? 'unknown'}`);
    }
  } catch (error) {
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-public-key',
      cause: error,
    });
  }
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
 * Fetch the latest GitHub Release metadata and verify `SHA256SUMS` against `SHA256SUMS.sig`
 * using the trusted Ed25519 public key. Does not download the release archive.
 */
export async function readGithubReleaseHead(input: {
  source: GithubReleasesNodeUpdateSource;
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
    const publicKeyPem = await resolveGithubReleasePublicKeyPem(
      input.source.publicKeyFile,
    );
    const metadataBytes = await fetchBoundedWithRedirects({
      url: new URL(`repos/${repository}/releases/latest`, apiBase),
      maxBytes: NODE_UPDATE_METADATA_MAX_BYTES,
      allowLoopbackHttp,
      accept: 'application/vnd.github+json',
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
    const checksums = verifyGithubReleaseChecksums({
      sumsBytes,
      signatureBytes,
      publicKeyPem,
    });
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
        metadataBytes.byteLength + sumsBytes.byteLength + signatureBytes.byteLength,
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
